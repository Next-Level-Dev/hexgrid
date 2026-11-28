/**
 * Express REST API Routes for HexGrid Tactics
 * Authoritative Server Validation on all Actions and Permissions
 */
import { Router, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { db } from './db';
import { gameService } from './gameService';
import {
  AuthenticatedRequest,
  authenticatePlayer,
  requireAuth,
  requireAdmin,
  requireSameOrigin,
  createPlayerSession,
  clearPlayerSessionCookie,
  generateSecureToken,
  hashToken,
  hashPassword,
  verifyPassword,
  validatePassword,
  INVITE_MAX_AGE_MS,
} from './auth';
import {
  ActionData,
  ActionModeKey,
  ActionSubmission,
  Building,
  Player,
  BuildingType,
  GameEngineEvent,
  GameStateData,
  GameRecord,
} from '../src/types/game';
import {
  ALL_BUILDING_TYPES,
  ALL_ACTION_MODE_KEYS,
  isValidMapSize,
  isValidPlayerHealth,
  isValidRewardPool,
  isValidNukeUnlockDay,
  getActionMode,
  getActionModeKey,
  getActionPriorityGroup,
  isTileNukeBlocked,
} from '../src/game/rules';

export const apiRouter = Router();

apiRouter.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

apiRouter.use(authenticatePlayer);

/**
 * The day currently being calculated during the closed phase must stay sealed.
 * Only the previous day (and earlier) is visible until the open phase begins.
 */
function getHighestVisibleDay(game: { currentDay: number; phase: string }): number {
  if (!game || game.currentDay <= 0) return 0;
  if (game.phase === 'closed') return Math.max(1, game.currentDay - 1);
  return game.currentDay;
}

function isActionPlannable(
  action: ActionData,
  game: GameRecord,
  state: GameStateData | null
): boolean {
  const mode = getActionMode(action);
  const modeKey = getActionModeKey(action.actionType, mode);
  if (modeKey && !game.enabledActionModes[modeKey]) return false;

  if (action.actionType === 'build') {
    return Boolean(action.buildingType && game.enabledBuildings[action.buildingType]);
  }
  if (action.actionType === 'claim_bank') return game.enabledBuildings.bank;
  if (action.actionType === 'launch_nuke') {
    if (!game.enabledBuildings.silo || game.currentDay < game.nukeUnlockDay) return false;
    if (state && action.x !== undefined && action.y !== undefined) {
      return !isTileNukeBlocked(state.buildings, action.x, action.y);
    }
    return true;
  }
  return true;
}

/**
 * Overlays the live (or latest visible) game snapshot onto the stored player
 * records. Points, health, position and alive state only exist inside the game
 * state, so without this the API would keep returning the placeholder values
 * (1 point, full health) after a server restart.
 */
function withLivePlayerState(players: Player[], game: GameRecord | null): Player[] {
  if (!game || game.currentDay <= 0) return players;

  const visibleDay = getHighestVisibleDay(game);
  if (visibleDay <= 0) return players;

  const state = db.getGameState(game.id, visibleDay);
  if (!state) return players;

  return players.map((player) => {
    const snap = state.data.players[player.id];
    return snap ? { ...player, ...snap } : player;
  });
}

function findPlayerByUsername(username: string, excludeId?: string): Player | undefined {
  const normalized = username.trim().toLowerCase();
  return db
    .getAllPlayers()
    .find((p) => p.id !== excludeId && p.username.trim().toLowerCase() === normalized);
}

/**
 * Mines are private: reconstruct their owners from every state up to the
 * requested day so triggered/destroyed mines can still be attributed even
 * though they have been removed from the final building list.
 */
function buildMineOwnerMap(gameId: string, upToDay: number): Map<string, string> {
  const owners = new Map<string, string>();
  for (const record of db.getGameStatesUpTo(gameId, upToDay)) {
    for (const building of record.data.buildings) {
      if (building.type === 'mine' && !owners.has(building.id)) {
        owners.set(building.id, building.ownerId);
      }
    }
    for (const event of record.data.events ?? []) {
      if (
        event.type === 'build' &&
        event.buildingType === 'mine' &&
        event.buildingId &&
        event.playerId
      ) {
        owners.set(event.buildingId, event.playerId);
      }
    }
  }
  return owners;
}

/**
 * Removes every trace of mines the viewer does not own, including coordinates
 * and coordinate-bearing descriptions embedded in replay events.
 */
function sanitizeStateForViewer(
  data: GameStateData,
  viewerId: string | undefined,
  mineOwners: Map<string, string>,
  revealMines: boolean
): GameStateData {
  // Once the game is over, mines are no longer secret and the full replay is
  // safe to reveal.
  if (revealMines) {
    return data;
  }

  const buildings = data.buildings.filter(
    (building) => building.type !== 'mine' || building.ownerId === viewerId
  );

  const events = data.events
    ?.map((event): GameEngineEvent | null => {
      const isMineEvent =
        event.type === 'mine_triggered' ||
        (event.buildingType === 'mine' &&
          (event.type === 'build' || event.type === 'building_destroyed'));
      if (!isMineEvent) return event;

      const ownerId =
        event.type === 'build'
          ? event.playerId
          : event.buildingId
            ? mineOwners.get(event.buildingId)
            : undefined;

      if (ownerId && viewerId && ownerId === viewerId) return event;

      // Omit destroyed-mine events entirely: even without coordinates, they
      // could be correlated with the public attack/nuke target that caused
      // the destruction, revealing where the mine was.
      if (event.type === 'building_destroyed') return null;

      // Other players' placements are skipped completely during a live game
      // so replays never mention that a hidden mine was built.
      if (event.type === 'build') return null;

      const redacted: GameEngineEvent = { ...event };
      delete redacted.fromX;
      delete redacted.fromY;
      delete redacted.toX;
      delete redacted.toY;

      if (event.type === 'mine_triggered') {
        redacted.description = `A hidden mine detonated! -${event.damage ?? 0} HP`;
      }

      return redacted;
    })
    .filter((event): event is GameEngineEvent => event !== null);

  return { ...data, buildings, events };
}

// --- User & Session Info ---

apiRouter.get('/me', (req: AuthenticatedRequest, res: Response) => {
  const game = db.getCurrentGame();
  const allPlayers = withLivePlayerState(db.getAllPlayers(), game);
  const player = req.player
    ? allPlayers.find((p) => p.id === req.player!.id) ?? req.player
    : null;
  res.json({
    player,
    allPlayers,
  });
});


type InviteLookup =
  | { invite: any; player: Player }
  | { error: string; status: number };

function lookupInvitation(token: unknown): InviteLookup {
  if (typeof token !== 'string' || !token.trim()) {
    return { error: 'Invitation token is required', status: 400 };
  }

  const invite = db.getInvitationByHash(hashToken(token.trim()));
  if (!invite) {
    return { error: 'Invalid or expired invitation link', status: 400 };
  }
  if (new Date(invite.expires_at).getTime() <= Date.now()) {
    return { error: 'Invitation link has expired', status: 400 };
  }

  const player = invite.player_id
    ? db.getPlayer(invite.player_id) ?? null
    : findPlayerByUsername(invite.username) ?? null;
  if (!player) {
    return { error: 'The invited operative no longer exists', status: 404 };
  }

  return { invite, player };
}

apiRouter.get('/auth/invite/:token', (req: AuthenticatedRequest, res: Response) => {
  const lookup = lookupInvitation(req.params.token);
  if ('error' in lookup) {
    res.status(lookup.status).json({ error: lookup.error });
    return;
  }

  res.json({
    invitation: {
      playerId: lookup.player.id,
      username: lookup.player.username,
      avatarUrl: lookup.player.avatarUrl,
      expiresAt: lookup.invite.expires_at,
    },
  });
});

apiRouter.post(
  '/auth/set-password',
  requireSameOrigin,
  (req: AuthenticatedRequest, res: Response) => {
    const lookup = lookupInvitation(req.body?.token);
    if ('error' in lookup) {
      res.status(lookup.status).json({ error: lookup.error });
      return;
    }
    if (lookup.player.isAdmin) {
      res.status(403).json({
        error: 'The admin password can only be set with ADMIN_PASSWORD in the server .env file.',
      });
      return;
    }

    const passwordError = validatePassword(req.body?.password);
    if (passwordError) {
      res.status(400).json({ error: passwordError });
      return;
    }

    db.setPlayerPasswordHash(lookup.player.id, hashPassword(req.body.password));
    db.revokePlayerSessions(lookup.player.id);
    db.markInvitationUsed(lookup.invite.id);
    if (req.player?.id === lookup.player.id) clearPlayerSessionCookie(res);

    res.json({ success: true, playerId: lookup.player.id });
  }
);

apiRouter.post('/auth/login', requireSameOrigin, (req: AuthenticatedRequest, res: Response) => {
  const { playerId, password } = req.body ?? {};
  if (typeof playerId !== 'string' || !playerId || typeof password !== 'string' || !password) {
    res.status(400).json({ error: 'Operative and password are required' });
    return;
  }

  const player = db.getPlayer(playerId);
  const storedHash = db.getPlayerPasswordHash(playerId);
  if (!player || !verifyPassword(password, storedHash)) {
    res.status(401).json({
      error: 'Incorrect password. If no password is set, ask an administrator for a reset link.',
    });
    return;
  }

  createPlayerSession(res, player);
  res.json({ success: true, player });
});

// Logout
apiRouter.post(
  '/auth/logout',
  requireSameOrigin,
  requireAuth,
  (req: AuthenticatedRequest, res: Response) => {
    if (req.sessionId) {
      db.revokeSession(req.sessionId);
    }
    clearPlayerSessionCookie(res);
    res.json({ success: true });
  }
);

// --- Game Status & Schedule ---

apiRouter.get('/game/current', (req: AuthenticatedRequest, res: Response) => {
  const game = db.getCurrentGame();
  if (!game) {
    res.status(404).json({ error: 'No active game' });
    return;
  }

  const now = Date.now();
  const endsAt = new Date(game.phaseEndsAt).getTime();
  const secondsRemaining = Math.max(0, Math.floor((endsAt - now) / 1000));

  // Determine user's last viewed day
  let lastDayViewed = game.currentDay;
  let peaceVote: 'yes' | 'no' = 'no';
  if (req.player) {
    const membership = req.player.games[game.id];
    if (membership?.lastDayViewed) {
      lastDayViewed = membership.lastDayViewed;
    }
    if (membership?.peaceVote) {
      peaceVote = membership.peaceVote;
    }
  }

  const version = `${game.id}:${game.revision}:${lastDayViewed}:${peaceVote}`;
  const requestedVersion = typeof req.query.version === 'string' ? req.query.version : '';
  res.set('Cache-Control', 'no-store');

  if (requestedVersion === version) {
    res.json({ version, secondsRemaining, unchanged: true });
    return;
  }

  res.json({
    version,
    secondsRemaining,
    game,
    timer: {
      phase: game.phase,
      phaseStartedAt: game.phaseStartedAt,
      phaseEndsAt: game.phaseEndsAt,
      secondsRemaining,
      isClosed: game.phase === 'closed',
    },
    userContext: {
      lastDayViewed,
      peaceVote,
    },
  });
});

// --- Game State (Day Inspection) ---

apiRouter.get('/game/state/:day', (req: AuthenticatedRequest, res: Response) => {
  const game = db.getCurrentGame();
  if (!game) {
    res.status(404).json({ error: 'No active game' });
    return;
  }

  const requestedDay = parseInt(req.params.day, 10);
  if (isNaN(requestedDay) || requestedDay < 1) {
    res.status(400).json({ error: 'Invalid day number' });
    return;
  }

  const highestVisibleDay = getHighestVisibleDay(game);
  if (requestedDay > highestVisibleDay) {
    res.status(403).json({
      error:
        game.phase === 'closed'
          ? `Day ${requestedDay} is sealed while the closed phase is calculating`
          : `Day ${requestedDay} has not been reached yet`,
    });
    return;
  }

  const stateRecord = db.getGameState(game.id, requestedDay);
  if (!stateRecord) {
    res.status(404).json({ error: `State for Day ${requestedDay} not found` });
    return;
  }

  // Mines stay private while the game is running. Once it is over the full
  // board (including every mine) can be revealed for post-game replays.
  const viewerId = req.player?.id;
  const mineOwners = buildMineOwnerMap(game.id, requestedDay);
  const sanitizedState = sanitizeStateForViewer(
    stateRecord.data,
    viewerId,
    mineOwners,
    game.phase === 'over'
  );

  res.json({
    day: stateRecord.day,
    gameId: stateRecord.gameId,
    state: sanitizedState,
  });
});

// --- Action Planning & Submissions ---

apiRouter.get('/game/actions', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const game = db.getCurrentGame();
  if (!game) {
    res.status(404).json({ error: 'No active game' });
    return;
  }

  const highestVisibleDay = getHighestVisibleDay(game);
  const requestedDay =
    req.query.day !== undefined ? Number(req.query.day) : highestVisibleDay;
  if (
    !Number.isInteger(requestedDay) ||
    requestedDay < 1 ||
    requestedDay > highestVisibleDay
  ) {
    res.status(400).json({ error: 'Invalid or sealed day' });
    return;
  }

  const state = db.getGameState(game.id, requestedDay);
  const actions = db
    .getPlayerActionsForDay(game.id, requestedDay, req.player!.id)
    .filter((action) => isActionPlannable(action.data, game, state?.data ?? null));
  res.json({ actions });
});

apiRouter.post('/game/actions', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const game = db.getCurrentGame();
  if (!game) {
    res.status(404).json({ error: 'No active game' });
    return;
  }

  // 1. Validate Phase
  if (game.phase !== 'open') {
    res.status(403).json({ error: 'Actions can only be submitted during the OPEN phase' });
    return;
  }

  // 2. Validate Player Status
  const currentState = db.getGameState(game.id, game.currentDay);
  const playerSnap = currentState?.data.players[req.player!.id];
  if (!playerSnap || !playerSnap.isAlive) {
    res.status(403).json({ error: 'Deceased players cannot submit actions' });
    return;
  }

  // 3. Parse and validate action payload
  const rawActions = req.body.actions;
  if (!Array.isArray(rawActions)) {
    res.status(400).json({ error: 'Actions payload must be an array' });
    return;
  }

  // Reject any action that references a building type disabled for this game.
  const nukeSiloIds = new Set<string>();
  for (const item of rawActions) {
    const disabledBuildingType: BuildingType | null =
      item.actionType === 'build'
        ? (item.buildingType as BuildingType)
        : item.actionType === 'claim_bank'
        ? 'bank'
        : item.actionType === 'launch_nuke'
        ? 'silo'
        : null;

    if (disabledBuildingType && !game.enabledBuildings[disabledBuildingType]) {
      res.status(400).json({
        error: `${disabledBuildingType} buildings are disabled in this game`,
      });
      return;
    }

    const mode = getActionMode(item);
    const modeKey = getActionModeKey(item.actionType, mode);
    if (modeKey && !game.enabledActionModes[modeKey]) {
      res.status(400).json({ error: `${modeKey} mode is disabled in this game` });
      return;
    }

    if (item.actionType === 'send_points' || item.actionType === 'attack') {
      const amount = Number(item.amount);
      if (!Number.isInteger(amount) || amount < 1) {
        res.status(400).json({ error: 'Amount must be a whole number of 1 or greater' });
        return;
      }
    }

    if (item.actionType === 'send_points') {
      const targetPlayerId =
        typeof item.targetPlayerId === 'string' ? item.targetPlayerId : '';
      const target = targetPlayerId
        ? currentState?.data.players[targetPlayerId]
        : undefined;
      if (!target || !target.isAlive || targetPlayerId === req.player!.id) {
        res.status(400).json({ error: 'Transfer target must be a living opponent' });
        return;
      }
      if (mode === 'ranged') {
        const dx = Math.abs(target.x - playerSnap.x);
        const dy = Math.abs(target.y - playerSnap.y);
        if (dx > 2 || dy > 2 || (dx === 2 && dy === 2) || (dx === 0 && dy === 0)) {
          res.status(400).json({ error: 'Ranged transfer target must be in your current range' });
          return;
        }
      }
    }

    if (item.actionType === 'attack') {
      const targetX = Number(item.x);
      const targetY = Number(item.y);
      if (
        !Number.isInteger(targetX) ||
        !Number.isInteger(targetY) ||
        targetX < 1 ||
        targetX > game.mapSize ||
        targetY < 1 ||
        targetY > game.mapSize
      ) {
        res.status(400).json({ error: 'Attack target must be a valid tile on the map' });
        return;
      }
      if (mode === 'ranged') {
        const dx = Math.abs(targetX - playerSnap.x);
        const dy = Math.abs(targetY - playerSnap.y);
        if (dx > 2 || dy > 2 || (dx === 2 && dy === 2) || (dx === 0 && dy === 0)) {
          res.status(400).json({ error: 'Ranged attack target must be in your current range' });
          return;
        }
      }
    }

    if (item.actionType === 'launch_nuke') {
      if (game.currentDay < game.nukeUnlockDay) {
        res.status(400).json({ error: `Nukes are locked until Day ${game.nukeUnlockDay}` });
        return;
      }

      const buildingId = typeof item.buildingId === 'string' ? item.buildingId : '';
      const silo = buildingId
        ? currentState.data.buildings.find((b) => b.id === buildingId)
        : undefined;
      if (
        !silo ||
        silo.type !== 'silo' ||
        silo.ownerId !== req.player!.id ||
        !silo.isArmed ||
        silo.isSpent
      ) {
        res.status(400).json({
          error: 'Nuclear launches must target one of your ready, armed silos',
        });
        return;
      }
      if (nukeSiloIds.has(buildingId)) {
        res.status(400).json({ error: 'Each ready silo can only be assigned one nuclear target' });
        return;
      }
      nukeSiloIds.add(buildingId);

      const targetX = parseInt(item.x, 10);
      const targetY = parseInt(item.y, 10);
      if (
        !Number.isInteger(targetX) ||
        !Number.isInteger(targetY) ||
        targetX < 1 ||
        targetX > game.mapSize ||
        targetY < 1 ||
        targetY > game.mapSize
      ) {
        res.status(400).json({ error: 'Nuclear target must be a valid tile on the map' });
        return;
      }
      if (isTileNukeBlocked(currentState?.data.buildings ?? [], targetX, targetY)) {
        res.status(400).json({ error: 'Nuclear target is jammed by a signal blocker' });
        return;
      }
    }
  }

  const validatedActions: ActionSubmission[] = rawActions.map((item, idx) => {
    const actType = item.actionType;
    const priorityGroup = getActionPriorityGroup(actType);
    return {
      id: uuidv4(),
      gameId: game.id,
      day: game.currentDay,
      playerId: req.player!.id,
      priorityGroup,
      data: {
        actionType: actType,
        targetPlayerId: item.targetPlayerId,
        amount: item.amount ? Math.max(1, parseInt(item.amount, 10)) : 1,
        allowPartial: Boolean(item.allowPartial),
        buildingType: item.buildingType,
        buildingId: item.buildingId,
        x: item.x !== undefined ? parseInt(item.x, 10) : undefined,
        y: item.y !== undefined ? parseInt(item.y, 10) : undefined,
        direction: item.direction,
        mode:
          actType === 'send_points' || actType === 'attack'
            ? getActionMode(item)
            : undefined,
        orderIndex: idx,
      },
    };
  });

  db.setPlayerActionsForDay(game.id, game.currentDay, req.player!.id, validatedActions);
  res.json({ success: true, count: validatedActions.length });
});

// --- World Peace Voting ---

apiRouter.post('/game/vote', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const game = db.getCurrentGame();
  if (!game) {
    res.status(404).json({ error: 'No active game' });
    return;
  }

  if (game.phase !== 'open') {
    res.status(403).json({ error: 'Votes can only be changed during the OPEN phase' });
    return;
  }

  const { vote } = req.body;
  if (vote !== 'yes' && vote !== 'no') {
    res.status(400).json({ error: 'Vote must be "yes" or "no"' });
    return;
  }

  const player = req.player!;
  const currentState = db.getGameState(game.id, game.currentDay);
  const playerSnap = currentState?.data.players[player.id];
  if (!player.isAlive || (playerSnap && !playerSnap.isAlive)) {
    res.status(403).json({ error: 'Eliminated players cannot vote on world peace' });
    return;
  }

  if (currentState && currentState.data.players[player.id]) {
    currentState.data.players[player.id].peaceVote = vote;
    db.saveGameState(currentState);
  }

  player.peaceVote = vote;
  if (!player.games[game.id]) {
    player.games[game.id] = { lastDayViewed: game.currentDay, peaceVote: vote };
  } else {
    player.games[game.id].peaceVote = vote;
  }
  db.savePlayer(player);

  res.json({ success: true, vote });
});

apiRouter.post('/game/give-up', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const result = gameService.giveUp(req.player!.id);
  if (!result.success) {
    res.status(400).json({ error: result.error || 'Failed to give up' });
    return;
  }
  res.json({ success: true, game: result.game, endReason: result.endReason });
});

// --- Progress to Next Day Record ---

apiRouter.post('/game/progress', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const game = db.getCurrentGame();
  if (!game) {
    res.status(404).json({ error: 'No active game' });
    return;
  }

  const { day } = req.body;
  const targetDay = parseInt(day, 10);
  if (isNaN(targetDay) || targetDay < 1) {
    res.status(400).json({ error: 'Invalid day' });
    return;
  }

  const highestVisibleDay = getHighestVisibleDay(game);
  if (targetDay > highestVisibleDay) {
    res.status(403).json({ error: 'Cannot record progress for a sealed or unreached day' });
    return;
  }

  const player = req.player!;
  const currentGameMembership = player.games[game.id] || { lastDayViewed: 1, peaceVote: 'no' };

  // Viewing an old day must never reduce last_day_viewed
  currentGameMembership.lastDayViewed = Math.max(currentGameMembership.lastDayViewed, targetDay);
  player.games[game.id] = currentGameMembership;
  db.savePlayer(player);

  res.json({ success: true, lastDayViewed: currentGameMembership.lastDayViewed });
});

// --- Admin Endpoints ---

apiRouter.post('/admin/players', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const { username, avatarUrl } = req.body;
  if (!username || !username.trim()) {
    res.status(400).json({ error: 'Username is required' });
    return;
  }
  if (findPlayerByUsername(username)) {
    res.status(409).json({ error: 'That username is already taken' });
    return;
  }

  const playerId = uuidv4();
  const newPlayer: Player = {
    id: playerId,
    username: username.trim(),
    avatarUrl: avatarUrl?.trim() || `https://api.dicebear.com/10.x/initial-face/svg?seed=${encodeURIComponent(username.trim())}`,
    health: 3,
    points: 1,
    tokens: 0,
    x: 13,
    y: 13,
    isAlive: true,
    isAdmin: false,
    peaceVote: 'no',
    stats: { gamesPlayed: 0, worldPeaces: 0, lastOneStandings: 0, deaths: 0 },
    games: {},
  };
  db.savePlayer(newPlayer);

  res.json({
    success: true,
    player: newPlayer,
  });
});

// Generate a one-time password reset link for a non-admin player. The admin
// password is supplied only by ADMIN_PASSWORD in the server .env file.
apiRouter.post('/admin/players/:id/auth-link', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const player = db.getPlayer(req.params.id);
  if (!player) {
    res.status(404).json({ error: 'Player not found' });
    return;
  }
  if (player.isAdmin) {
    res.status(403).json({
      error: 'The admin password can only be set with ADMIN_PASSWORD in the server .env file.',
    });
    return;
  }

  const rawToken = generateSecureToken();
  const tokenHash = hashToken(rawToken);
  const inviteId = uuidv4();
  const expiresAt = new Date(Date.now() + INVITE_MAX_AGE_MS).toISOString();

  db.createInvitation(inviteId, tokenHash, player.id, player.username, req.player?.id || null, expiresAt);

  res.json({
    success: true,
    player,
    invitation: {
      token: rawToken,
      inviteUrl: `/invite/${rawToken}`,
      expiresAt,
    },
  });
});

apiRouter.patch('/admin/players/:id', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const player = db.getPlayer(req.params.id);
  if (!player) {
    res.status(404).json({ error: 'Player not found' });
    return;
  }

  const { username, avatarUrl } = req.body;
  if (username && username.trim()) {
    const trimmed = username.trim();
    if (findPlayerByUsername(trimmed, player.id)) {
      res.status(409).json({ error: 'That username is already taken' });
      return;
    }
    player.username = trimmed;
  }
  if (avatarUrl && avatarUrl.trim()) player.avatarUrl = avatarUrl.trim();

  db.savePlayer(player);

  // Also update live state snapshot if player is participating in current game
  const game = db.getCurrentGame();
  if (game && game.currentDay > 0) {
    const state = db.getGameState(game.id, game.currentDay);
    if (state && state.data.players[player.id]) {
      state.data.players[player.id].username = player.username;
      state.data.players[player.id].avatarUrl = player.avatarUrl;
      db.saveGameState(state);
    }
  }

  res.json({ success: true, player });
});

apiRouter.post('/admin/players/:id/reset-sessions', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  db.revokePlayerSessions(req.params.id);
  res.json({ success: true, message: 'All sessions for player revoked' });
});

apiRouter.delete('/admin/players/:id', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const player = db.getPlayer(req.params.id);
  if (!player) {
    res.status(404).json({ error: 'Player not found' });
    return;
  }

  if (player.isAdmin) {
    res.status(403).json({
      error: 'Administrator accounts cannot be deleted from the admin console.',
    });
    return;
  }

  // Keep active games internally consistent: a participating player cannot be
  // removed while their snapshot is still being resolved.
  const game = db.getCurrentGame();
  if (game && game.currentDay > 0 && game.phase !== 'over') {
    const state = db.getGameState(game.id, game.currentDay);
    if (state && state.data.players[player.id]) {
      res.status(409).json({
        error:
          'Cannot delete a player who is participating in the active game. Reset or finish the game first.',
      });
      return;
    }
  }

  db.deletePlayer(player.id);
  res.json({ success: true, message: `Player ${player.username} deleted` });
});

apiRouter.post('/admin/start-game', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const {
    mapSize,
    playerHealth,
    rewardPool,
    enabledBuildings,
    enabledActionModes,
    nukeUnlockDay,
    participantIds,
  } = req.body || {};

  if (mapSize !== undefined) {
    const parsedMapSize = Number(mapSize);
    if (!isValidMapSize(parsedMapSize)) {
      res.status(400).json({
        error: 'Map size must be between 10 and 50 in increments of 5',
      });
      return;
    }
  }

  if (playerHealth !== undefined) {
    const parsedPlayerHealth = Number(playerHealth);
    if (!isValidPlayerHealth(parsedPlayerHealth)) {
      res.status(400).json({
        error: 'Player health must be between 1 and 10 in increments of 1',
      });
      return;
    }
  }

  if (rewardPool !== undefined) {
    const parsedRewardPool = Number(rewardPool);
    if (!isValidRewardPool(parsedRewardPool)) {
      res.status(400).json({
        error: 'Reward pool must be a whole number of 0 or greater',
      });
      return;
    }
  }

  if (nukeUnlockDay !== undefined) {
    const parsedNukeUnlockDay = Number(nukeUnlockDay);
    if (!isValidNukeUnlockDay(parsedNukeUnlockDay)) {
      res.status(400).json({
        error: 'Nuke unlock day must be a whole number between 1 and 999',
      });
      return;
    }
  }

  if (participantIds !== undefined) {
    if (
      !Array.isArray(participantIds) ||
      participantIds.length === 0 ||
      !participantIds.every((id) => typeof id === 'string')
    ) {
      res.status(400).json({ error: 'Select at least one operative to spawn' });
      return;
    }
    if (new Set(participantIds).size !== participantIds.length) {
      res.status(400).json({ error: 'Duplicate operatives cannot be selected' });
      return;
    }
    const knownIds = new Set(db.getAllPlayers().map((p) => p.id));
    if (!participantIds.every((id: string) => knownIds.has(id))) {
      res.status(400).json({ error: 'One or more selected operatives do not exist' });
      return;
    }
  }

  const buildingOverrides: Partial<Record<BuildingType, boolean>> = {};
  if (enabledBuildings && typeof enabledBuildings === 'object') {
    for (const type of ALL_BUILDING_TYPES) {
      if (typeof enabledBuildings[type] === 'boolean') {
        buildingOverrides[type] = enabledBuildings[type];
      }
    }
  }

  const actionModeOverrides: Partial<Record<ActionModeKey, boolean>> = {};
  if (enabledActionModes && typeof enabledActionModes === 'object') {
    for (const key of ALL_ACTION_MODE_KEYS) {
      if (typeof enabledActionModes[key] === 'boolean') {
        actionModeOverrides[key] = enabledActionModes[key];
      }
    }
  }

  const game = gameService.startNewGame({
    mapSize: mapSize !== undefined ? Number(mapSize) : undefined,
    playerHealth: playerHealth !== undefined ? Number(playerHealth) : undefined,
    rewardPool: rewardPool !== undefined ? Number(rewardPool) : undefined,
    enabledBuildings: buildingOverrides,
    enabledActionModes: actionModeOverrides,
    nukeUnlockDay: nukeUnlockDay !== undefined ? Number(nukeUnlockDay) : undefined,
    participantIds: participantIds as string[] | undefined,
  });
  res.json({ success: true, game });
});

apiRouter.post('/admin/end-game-world-peace', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const result = gameService.endGameEarly();
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json({
    success: true,
    game: result.game,
    distributed: result.distributed,
    perPlayer: result.perPlayer,
  });
});

apiRouter.patch('/admin/game/reward-pool', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const { rewardPool } = req.body || {};
  const parsedRewardPool = Number(rewardPool);

  if (!isValidRewardPool(parsedRewardPool)) {
    res.status(400).json({ error: 'Reward pool must be a whole number of 0 or greater' });
    return;
  }

  const result = gameService.updateRewardPool(parsedRewardPool);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json({ success: true, game: result.game });
});

apiRouter.patch(
  '/admin/game/action-modes',
  requireAdmin,
  (req: AuthenticatedRequest, res: Response) => {
    const { modeKey, enabled } = req.body || {};

    if (!ALL_ACTION_MODE_KEYS.includes(modeKey)) {
      res.status(400).json({ error: 'Unknown action mode' });
      return;
    }
    if (typeof enabled !== 'boolean') {
      res.status(400).json({ error: 'enabled must be a boolean' });
      return;
    }

    const result = gameService.updateActionMode(modeKey as ActionModeKey, enabled);
    if (!result.success) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({ success: true, game: result.game });
  }
);

apiRouter.patch(
  '/admin/game/nuke-unlock-day',
  requireAdmin,
  (req: AuthenticatedRequest, res: Response) => {
    const parsedNukeUnlockDay = Number(req.body?.nukeUnlockDay);

    if (!isValidNukeUnlockDay(parsedNukeUnlockDay)) {
      res.status(400).json({
        error: 'Nuke unlock day must be a whole number between 1 and 999',
      });
      return;
    }

    const result = gameService.updateNukeUnlockDay(parsedNukeUnlockDay);
    if (!result.success) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({ success: true, game: result.game });
  }
);

apiRouter.patch('/admin/game/buildings', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const { buildingType, enabled } = req.body || {};

  if (!ALL_BUILDING_TYPES.includes(buildingType)) {
    res.status(400).json({ error: 'Unknown building type' });
    return;
  }
  if (typeof enabled !== 'boolean') {
    res.status(400).json({ error: 'enabled must be a boolean' });
    return;
  }

  const result = gameService.setBuildingEnabled(buildingType as BuildingType, enabled);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json({ success: true, game: result.game });
});

apiRouter.post('/admin/resolve-day', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const result = gameService.resolveCurrentDay();
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json({ success: true, game: result.game });
});

apiRouter.post('/admin/reset-game', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const game = gameService.resetToWaiting();
  res.json({ success: true, game });
});

apiRouter.get('/admin/audit-logs', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  res.json({ logs: gameService.auditLogs });
});
