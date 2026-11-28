/**
 * Game Service: Manages game lifecycle, database persistence, UTC cycle scheduling, and atomic round processing.
 */
import { v4 as uuidv4 } from 'uuid';
import { db } from './db';
import { GameEngine } from './engine';
import {
  GameRecord,
  GameStateRecord,
  Player,
  Phase,
  BuildingType,
  ActionModeKey,
} from '../src/types/game';
import {
  GAME_RULES,
  ALL_BUILDING_TYPES,
  ALL_ACTION_MODE_KEYS,
  DEFAULT_MAP_SIZE,
  DEFAULT_PLAYER_HEALTH,
  DEFAULT_REWARD_POOL,
  DEFAULT_NUKE_UNLOCK_DAY,
  NUKE_UNLOCK_DAY_MIN,
  NUKE_UNLOCK_DAY_MAX,
  createDefaultBuildingConfig,
  createDefaultActionModes,
  isValidMapSize,
  isValidPlayerHealth,
  isValidRewardPool,
  isValidNukeUnlockDay,
  getRewardPerWinner,
  deterministicShuffle,
  generateSafeSpawnPosition,
} from '../src/game/rules';
import { backupDatabaseIfDue } from './backup';
import { ensureSingleAdmin } from './admin';

export interface StartGameOptions {
  mapSize?: number;
  playerHealth?: number;
  rewardPool?: number;
  enabledBuildings?: Partial<Record<BuildingType, boolean>>;
  enabledActionModes?: Partial<Record<ActionModeKey, boolean>>;
  nukeUnlockDay?: number;
  participantIds?: string[];
}

export class GameService {
  private static instance: GameService;
  private intervalTimer: NodeJS.Timeout | null = null;
  public auditLogs: Array<{ timestamp: string; level: 'info' | 'error'; message: string }> = [];

  private constructor() {
    this.ensureInitialized();
    backupDatabaseIfDue();
    this.startScheduler();
    setInterval(() => backupDatabaseIfDue(), 60 * 60 * 1000);
  }

  static getInstance(): GameService {
    if (!GameService.instance) {
      GameService.instance = new GameService();
    }
    return GameService.instance;
  }

  log(level: 'info' | 'error', message: string) {
    const entry = { timestamp: new Date().toISOString(), level, message };
    this.auditLogs.unshift(entry);
    if (this.auditLogs.length > 200) this.auditLogs.pop();
    console.log(`[GameService ${level.toUpperCase()}] ${message}`);
  }

  /**
   * Initializes initial admin and closed waiting game state if empty.
   */
  ensureInitialized() {
    // 1. Ensure exactly one Admin exists (and demote any legacy extra admins)
    const admin = ensureSingleAdmin();
    this.log('info', `Admin account ensured: ${admin.username} (${admin.id}).`);

    // 2. Ensure initial game exists in closed state waiting for admin to start
    let game = db.getCurrentGame();
    if (!game) {
      this.log('info', 'No active game found. Bootstrapping closed game waiting to be started...');
      this.bootstrapInitialGame();
    }
  }

  bootstrapInitialGame() {
    const gameId = uuidv4();
    const now = new Date();
    const { phaseStartedAt, phaseEndsAt } = this.getUtcPhaseWindow(now, 'closed');

    const game: GameRecord = {
      id: gameId,
      revision: 0,
      currentDay: 0,
      phase: 'closed',
      phaseStartedAt: phaseStartedAt.toISOString(),
      phaseEndsAt: phaseEndsAt.toISOString(),
      locked: false,
      endReason: 'waiting_to_start',
      mapSize: DEFAULT_MAP_SIZE,
      playerHealth: DEFAULT_PLAYER_HEALTH,
      rewardPool: DEFAULT_REWARD_POOL,
      enabledBuildings: createDefaultBuildingConfig(),
      enabledActionModes: createDefaultActionModes(),
      nukeUnlockDay: DEFAULT_NUKE_UNLOCK_DAY,
    };
    db.createGame(game);
    this.log('info', `Game ${gameId} initialized in closed state (waiting to be started).`);
  }

  /**
   * Starts a brand new game with the selected registered players.
   */
  startNewGame(options: StartGameOptions = {}): GameRecord {
    const gameId = uuidv4();
    const registeredPlayers = db.getAllPlayers();
    const selectedIds =
      options.participantIds === undefined ? null : new Set(options.participantIds);
    const allPlayers = selectedIds
      ? registeredPlayers.filter((p) => selectedIds.has(p.id))
      : registeredPlayers;
    if (allPlayers.length === 0) {
      throw new Error('At least one operative must be selected for the new game');
    }
    const spawnPositions: Array<{ x: number; y: number }> = [];

    const mapSize =
      options.mapSize !== undefined && isValidMapSize(options.mapSize)
        ? options.mapSize
        : DEFAULT_MAP_SIZE;
    const playerHealth =
      options.playerHealth !== undefined && isValidPlayerHealth(options.playerHealth)
        ? options.playerHealth
        : DEFAULT_PLAYER_HEALTH;
    const rewardPool =
      options.rewardPool !== undefined && isValidRewardPool(options.rewardPool)
        ? options.rewardPool
        : DEFAULT_REWARD_POOL;
    const enabledBuildings = createDefaultBuildingConfig();
    for (const type of ALL_BUILDING_TYPES) {
      if (typeof options.enabledBuildings?.[type] === 'boolean') {
        enabledBuildings[type] = options.enabledBuildings[type]!;
      }
    }
    const enabledActionModes = createDefaultActionModes();
    for (const key of ALL_ACTION_MODE_KEYS) {
      if (typeof options.enabledActionModes?.[key] === 'boolean') {
        enabledActionModes[key] = options.enabledActionModes[key]!;
      }
    }
    const nukeUnlockDay =
      options.nukeUnlockDay !== undefined && isValidNukeUnlockDay(options.nukeUnlockDay)
        ? options.nukeUnlockDay
        : DEFAULT_NUKE_UNLOCK_DAY;

    const playersSnapshot: Record<string, any> = {};
    for (const p of allPlayers) {
      const pos = generateSafeSpawnPosition(spawnPositions, mapSize);
      spawnPositions.push(pos);

      p.x = pos.x;
      p.y = pos.y;
      p.health = playerHealth;
      p.points = 1;
      p.isAlive = true;
      p.peaceVote = 'no';
      p.games[gameId] = { lastDayViewed: 1, peaceVote: 'no' };
      db.savePlayer(p);

      playersSnapshot[p.id] = {
        id: p.id,
        username: p.username,
        avatarUrl: p.avatarUrl,
        health: playerHealth,
        points: 1,
        x: pos.x,
        y: pos.y,
        isAlive: true,
        peaceVote: 'no',
      };
    }

    const now = new Date();
    const startingPhase = this.getExpectedUtcPhase(now);
    const { phaseStartedAt, phaseEndsAt } = this.getUtcPhaseWindow(now, startingPhase);

    const game: GameRecord = {
      id: gameId,
      revision: 0,
      currentDay: 1,
      phase: startingPhase,
      phaseStartedAt: phaseStartedAt.toISOString(),
      phaseEndsAt: phaseEndsAt.toISOString(),
      locked: false,
      endReason: null,
      mapSize,
      playerHealth,
      rewardPool,
      enabledBuildings,
      enabledActionModes,
      nukeUnlockDay,
    };
    db.createGame(game);

    const seed = Math.floor(Math.random() * 900000) + 100000;
    const priorityOrder = deterministicShuffle(allPlayers.map((p) => p.id), seed);

    const day1State: GameStateRecord = {
      id: uuidv4(),
      gameId,
      day: 1,
      locked: false,
      data: {
        prioritySeed: seed,
        playerPriorityOrder: priorityOrder,
        players: playersSnapshot,
        buildings: [],
        events: [],
      },
    };
    db.saveGameState(day1State);

    this.log('info', `New game ${gameId} launched on Day 1 with ${allPlayers.length} players!`);
    return game;
  }

  /**
   * Awards the current game's reward pool to surviving winners. The pool is
   * split equally with any remainder discarded (100 / 3 = 33 per winner).
   */
  private awardRewardTokens(
    game: GameRecord,
    winnerIds: string[],
    reason: NonNullable<GameRecord['endReason']>
  ): { pool: number; distributed: number; perWinner: number; winnerCount: number } {
    const uniqueWinnerIds = Array.from(new Set(winnerIds));
    const pool = Math.max(0, Math.floor(game.rewardPool || 0));
    const perWinner = getRewardPerWinner(pool, uniqueWinnerIds.length);
    let distributed = 0;

    if (perWinner > 0) {
      for (const playerId of uniqueWinnerIds) {
        const player = db.getPlayer(playerId);
        if (!player) continue;
        player.tokens = Math.max(0, Math.floor(player.tokens || 0)) + perWinner;
        db.savePlayer(player);
        distributed += perWinner;
      }
    }

    this.log(
      'info',
      `Game ${game.id} ended (${reason}). Awarded ${perWinner} token(s) to ${uniqueWinnerIds.length} winner(s) from a ${pool}-token pool (${distributed} distributed).`
    );

    return { pool, distributed, perWinner, winnerCount: uniqueWinnerIds.length };
  }

  /**
   * Calculates current UTC cycle phase ('open' or 'closed')
   */
  getExpectedUtcPhase(now: Date = new Date()): Phase {
    const hour = now.getUTCHours();
    const start = GAME_RULES.SCHEDULE.CLOSED_PHASE_START_HOUR_UTC;
    const end = (start + GAME_RULES.SCHEDULE.CLOSED_PHASE_DURATION_HOURS) % 24;
    // Closed window within one calendar day (e.g. 00:00–02:00) or wrapping
    // past midnight (e.g. 22:00–02:00).
    const isClosed = start <= end ? hour >= start && hour < end : hour >= start || hour < end;
    return isClosed ? 'closed' : 'open';
  }

  /**
   * Calculates start and end timestamps for the current UTC phase window.
   * If today's window has already elapsed, the next daily occurrence is
   * returned so the window is always forward-looking.
   */
  getUtcPhaseWindow(now: Date, phase: Phase): { phaseStartedAt: Date; phaseEndsAt: Date } {
    const y = now.getUTCFullYear();
    const m = now.getUTCMonth();
    const d = now.getUTCDate();

    let startHour: number;
    let durationHours: number;
    if (phase === 'open') {
      startHour = GAME_RULES.SCHEDULE.OPEN_PHASE_START_HOUR_UTC;
      durationHours = GAME_RULES.SCHEDULE.OPEN_PHASE_DURATION_HOURS;
    } else {
      startHour = GAME_RULES.SCHEDULE.CLOSED_PHASE_START_HOUR_UTC;
      durationHours = GAME_RULES.SCHEDULE.CLOSED_PHASE_DURATION_HOURS;
    }

    let start = new Date(Date.UTC(y, m, d, startHour, 0, 0));
    let end = new Date(
      Date.UTC(y, m, d + Math.floor((startHour + durationHours) / 24), (startHour + durationHours) % 24, 0, 0)
    );

    // Roll forward to the next daily occurrence once this one has passed.
    if (end.getTime() <= now.getTime()) {
      start = new Date(start.getTime() + 24 * 60 * 60 * 1000);
      end = new Date(end.getTime() + 24 * 60 * 60 * 1000);
    }

    return { phaseStartedAt: start, phaseEndsAt: end };
  }

  /**
   * Starts background scheduler tick checking UTC cycle
   */
  private startScheduler() {
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    this.intervalTimer = setInterval(() => {
      this.checkSchedulerTick();
    }, 15000); // Check every 15 seconds
  }

  checkSchedulerTick() {
    const game = db.getCurrentGame();
    if (!game || game.phase === 'over' || game.currentDay === 0 || game.endReason === 'waiting_to_start') {
      return; // Do not auto-advance if no game started or game is over
    }

    const now = new Date();
    const phaseExpired = now.getTime() >= new Date(game.phaseEndsAt).getTime();
    const expectedUtcPhase = this.getExpectedUtcPhase(now);

    // Repair a stale open-phase window (e.g. legacy games started with a past
    // end time) instead of prematurely resolving the round.
    if (game.phase === 'open' && expectedUtcPhase === 'open' && phaseExpired) {
      const { phaseStartedAt, phaseEndsAt } = this.getUtcPhaseWindow(now, 'open');
      game.phaseStartedAt = phaseStartedAt.toISOString();
      game.phaseEndsAt = phaseEndsAt.toISOString();
      db.updateGame(game);
      this.log('info', `Repaired OPEN phase window for game ${game.id} (ends ${game.phaseEndsAt}).`);
      return;
    }

    // Phase transitions follow the stored phaseEndsAt timestamps so manual
    // admin phase control is never overridden by the wall-clock UTC schedule.
    // If current phase has expired by timestamp, transition to the next phase:
    if (game.phase === 'open' && phaseExpired) {
      this.log('info', `Open phase expired. Transitioning to closed phase and processing round ${game.currentDay}...`);
      this.processRound(game.id, 'closed');
    } else if (game.phase === 'closed' && phaseExpired) {
      game.phase = 'open';
      game.phaseStartedAt = now.toISOString();
      game.phaseEndsAt = this.getNextOpenPhaseEnd(now).toISOString();
      db.updateGame(game);
      this.log('info', `Closed phase expired. Game ${game.id} is now OPEN for Day ${game.currentDay}`);
    }
  }

  /**
   * End timestamp of the next natural OPEN phase window: the next
   * closed-phase start boundary (e.g. 24:00/00:00 UTC) from now.
   */
  getNextOpenPhaseEnd(now: Date = new Date()): Date {
    const y = now.getUTCFullYear();
    const m = now.getUTCMonth();
    const d = now.getUTCDate();
    const closeHour = GAME_RULES.SCHEDULE.CLOSED_PHASE_START_HOUR_UTC;
    const todayEnd = new Date(Date.UTC(y, m, d, closeHour, 0, 0));
    return now.getTime() < todayEnd.getTime()
      ? todayEnd
      : new Date(Date.UTC(y, m, d + 1, closeHour, 0, 0));
  }

  /**
   * Admin trigger: instantly resolve the current day.
   * Calculates all planned actions for the current day and advances the game
   * to the next day in the OPEN phase, while keeping the timer untouched: the
   * new day still ends at the same scheduled UTC boundary (the daily cycle
   * moves exactly 24 hours), so early resolutions never drift the schedule
   * off its planned route.
   */
  resolveCurrentDay(): { success: boolean; error?: string; game?: GameRecord } {
    const game = db.getCurrentGame();
    if (!game) return { success: false, error: 'No active game found' };

    if (game.phase === 'over') {
      return { success: false, error: 'Current game has concluded. Launch a new game to restart.' };
    }
    if (game.currentDay === 0 || game.endReason === 'waiting_to_start') {
      return { success: false, error: 'Game has not started yet. Use Launch Game to start Day 1.' };
    }
    if (game.phase !== 'open') {
      return { success: false, error: 'The current day can only be resolved during the open phase.' };
    }

    const now = new Date();
    // The timer end is carried over to the next day so the countdown (and the
    // 24h UTC cycle it belongs to) stays exactly on its planned route.
    let nextPhaseEndsAt = new Date(game.phaseEndsAt);
    if (nextPhaseEndsAt.getTime() <= now.getTime()) {
      // Already-expired edge case: fall back to the next natural boundary.
      nextPhaseEndsAt = this.getNextOpenPhaseEnd(now);
    }

    this.log(
      'info',
      `Admin resolving Day ${game.currentDay}: calculating planned actions and advancing to the next day...`
    );
    const result = this.processRound(game.id, 'open');
    if (!result.success) return result;

    const updated = db.getCurrentGame()!;
    if (updated.phase === 'open') {
      updated.phaseStartedAt = now.toISOString();
      updated.phaseEndsAt = nextPhaseEndsAt.toISOString();
      db.updateGame(updated);
    }

    this.log(
      'info',
      `Game advanced to Day ${updated.currentDay} (OPEN). Timer unchanged — phase ends ${updated.phaseEndsAt}.`
    );
    return { success: true, game: updated };
  }

  /**
   * Authoritative, atomic round processing from Day N to Day N+1
   */
  processRound(gameId: string, targetPhase: Phase = 'open'): { success: boolean; error?: string } {
    const locked = db.lockGame(gameId);
    if (!locked) {
      this.log('error', `Cannot process round for game ${gameId}: already locked by another process.`);
      return { success: false, error: 'Game is currently locked for processing' };
    }

    try {
      const game = db.getGame(gameId);
      if (!game) {
        throw new Error(`Game ${gameId} not found`);
      }
      if (game.phase === 'over' || game.currentDay === 0) {
        throw new Error(`Game ${gameId} cannot be processed (status: ${game.phase}, day: ${game.currentDay})`);
      }

      const day = game.currentDay;
      const currentState = db.getGameState(gameId, day);
      if (!currentState) {
        throw new Error(`State for Day ${day} does not exist in game ${gameId}`);
      }

      const actions = db.getActionsForDay(gameId, day);
      const nextSeed = Math.floor(Math.random() * 900000) + 100000;

      this.log('info', `Resolving Day ${day} actions (${actions.length} action(s))...`);
      const { nextStateData, events, endReason } = GameEngine.resolveRound(
        currentState.data,
        actions,
        nextSeed,
        game.mapSize,
        game.enabledBuildings,
        game.playerHealth,
        day,
        game.enabledActionModes,
        game.nukeUnlockDay
      );

      // Save next Day N+1 state
      const nextDay = day + 1;
      const nextStateRecord: GameStateRecord = {
        id: uuidv4(),
        gameId,
        day: nextDay,
        locked: false,
        data: nextStateData,
      };
      db.saveGameState(nextStateRecord);

      // Update player statistics
      const allPlayers = db.getAllPlayers();
      for (const p of allPlayers) {
        const snap = nextStateData.players[p.id];
        if (snap) {
          const prevSnap = currentState.data.players[p.id];
          if (prevSnap && prevSnap.isAlive && !snap.isAlive) {
            p.stats.deaths += 1;
          }
          if (endReason === 'world_peace') {
            p.stats.gamesPlayed += 1;
            if (snap.isAlive) p.stats.worldPeaces += 1;
          } else if (endReason === 'last_player_standing') {
            p.stats.gamesPlayed += 1;
            if (snap.isAlive) p.stats.lastOneStandings += 1;
          }
          db.savePlayer(p);
        }
      }

      // Persistently award tokens to the game's surviving winners.
      if (endReason) {
        const winnerIds = Object.values(nextStateData.players)
          .filter((p) => p.isAlive)
          .map((p) => p.id);
        this.awardRewardTokens(game, winnerIds, endReason);
      }

      // Update game record
      const now = new Date();
      const { phaseEndsAt: utcPhaseEndsAt } = this.getUtcPhaseWindow(now, targetPhase);
      const naturalDurationMs =
        (targetPhase === 'closed'
          ? GAME_RULES.SCHEDULE.CLOSED_PHASE_DURATION_HOURS
          : GAME_RULES.SCHEDULE.OPEN_PHASE_DURATION_HOURS) *
        60 *
        60 *
        1000;

      game.currentDay = nextDay;
      if (endReason) {
        game.phase = 'over';
        game.endReason = endReason;
      } else {
        game.phase = targetPhase;
      }
      // Realign with the natural UTC window when it is close at hand, but
      // never run the phase longer than its normal duration when the round
      // is resolved off-grid (e.g. an admin ending the phase early).
      game.phaseStartedAt = now.toISOString();
      game.phaseEndsAt = new Date(
        Math.min(now.getTime() + naturalDurationMs, utcPhaseEndsAt.getTime())
      ).toISOString();
      game.locked = false;
      db.updateGame(game);

      this.log(
        'info',
        `Successfully advanced Game ${gameId} to Day ${nextDay}. Generated ${events.length} event(s). End condition: ${endReason || 'none'}`
      );

      return { success: true };
    } catch (err: any) {
      this.log('error', `Failed processing round for game ${gameId}: ${err?.message || err}`);
      db.unlockGame(gameId);
      return { success: false, error: err?.message || 'Processing failed' };
    }
  }

  /**
   * Enables or disables a building type for the current game.
   * Existing buildings remain on the map, but their interactions are rejected.
   */
  setBuildingEnabled(
    buildingType: BuildingType,
    enabled: boolean
  ): { success: boolean; error?: string; game?: GameRecord } {
    if (!ALL_BUILDING_TYPES.includes(buildingType)) {
      return { success: false, error: `Unknown building type: ${buildingType}` };
    }

    const game = db.getCurrentGame();
    if (!game) return { success: false, error: 'No active game found' };

    game.enabledBuildings = {
      ...game.enabledBuildings,
      [buildingType]: enabled,
    };
    db.updateGame(game);

    this.log(
      'info',
      `${buildingType.toUpperCase()} ${enabled ? 'enabled' : 'disabled'} for game ${game.id}.`
    );
    return { success: true, game };
  }

  /**
   * Updates the reward pool for the currently active game.
   */
  updateRewardPool(rewardPool: number): {
    success: boolean;
    error?: string;
    game?: GameRecord;
  } {
    if (!isValidRewardPool(rewardPool)) {
      return { success: false, error: 'Reward pool must be a whole number of 0 or greater' };
    }

    const game = db.getCurrentGame();
    if (!game) return { success: false, error: 'No active game found' };
    if (game.currentDay === 0 || game.endReason === 'waiting_to_start') {
      return { success: false, error: 'The game has not started yet.' };
    }
    if (game.phase === 'over') {
      return { success: false, error: 'The game has already concluded.' };
    }

    game.rewardPool = rewardPool;
    db.updateGame(game);

    this.log('info', `Reward pool updated to ${rewardPool} tokens for game ${game.id}.`);
    return { success: true, game };
  }

  updateActionMode(
    modeKey: ActionModeKey,
    enabled: boolean
  ): { success: boolean; error?: string; game?: GameRecord } {
    if (!ALL_ACTION_MODE_KEYS.includes(modeKey)) {
      return { success: false, error: `Unknown action mode: ${modeKey}` };
    }
    if (typeof enabled !== 'boolean') {
      return { success: false, error: 'enabled must be a boolean' };
    }

    const game = db.getCurrentGame();
    if (!game) return { success: false, error: 'No active game found' };

    game.enabledActionModes = {
      ...game.enabledActionModes,
      [modeKey]: enabled,
    };
    db.updateGame(game);

    this.log(
      'info',
      `${modeKey} ${enabled ? 'enabled' : 'disabled'} for game ${game.id}.`
    );
    return { success: true, game };
  }

  updateNukeUnlockDay(
    nukeUnlockDay: number
  ): { success: boolean; error?: string; game?: GameRecord } {
    if (!isValidNukeUnlockDay(nukeUnlockDay)) {
      return {
        success: false,
        error: `Nuke unlock day must be a whole number between ${NUKE_UNLOCK_DAY_MIN} and ${NUKE_UNLOCK_DAY_MAX}`,
      };
    }

    const game = db.getCurrentGame();
    if (!game) return { success: false, error: 'No active game found' };
    if (game.currentDay === 0 || game.endReason === 'waiting_to_start') {
      return { success: false, error: 'The game has not started yet.' };
    }
    if (game.phase === 'over') {
      return { success: false, error: 'The game has already concluded.' };
    }

    game.nukeUnlockDay = nukeUnlockDay;
    db.updateGame(game);

    this.log(
      'info',
      `Nuke unlock day updated to Day ${nukeUnlockDay} for game ${game.id}.`
    );
    return { success: true, game };
  }

  /**
   * Admin trigger: end the game immediately as World Peace.
   * The configured reward pool is split equally across surviving winners,
   * the game is marked over, and stats are updated.
   */
  endGameEarly(): {
    success: boolean;
    error?: string;
    game?: GameRecord;
    distributed?: number;
    perPlayer?: number;
  } {
    const game = db.getCurrentGame();
    if (!game) return { success: false, error: 'No active game found' };
    if (game.phase === 'over') {
      return { success: false, error: 'Current game has already concluded.' };
    }
    if (game.currentDay === 0 || game.endReason === 'waiting_to_start') {
      return { success: false, error: 'The game has not started yet.' };
    }

    const locked = db.lockGame(game.id);
    if (!locked) {
      return { success: false, error: 'Game is currently locked for processing' };
    }

    try {
      const state = db.getGameState(game.id, game.currentDay);
      if (!state) {
        throw new Error(`State for Day ${game.currentDay} does not exist`);
      }

      const participants = Object.values(state.data.players);
      const winnerIds = participants.filter((p) => p.isAlive).map((p) => p.id);

      // Mirror the same stat bookkeeping used by a naturally resolved
      // World Peace round.
      const allPlayers = db.getAllPlayers();
      for (const p of allPlayers) {
        const snap = state.data.players[p.id];
        if (snap) {
          p.stats.gamesPlayed += 1;
          if (snap.isAlive) p.stats.worldPeaces += 1;
          db.savePlayer(p);
        }
      }

      const reward = this.awardRewardTokens(game, winnerIds, 'world_peace');

      if (reward.pool > 0) {
        state.data.events = [
          ...(state.data.events ?? []),
          {
            id: uuidv4(),
            type: 'world_peace',
            description:
              reward.winnerCount > 0
                ? `World Peace declared. The ${reward.pool}-token reward pool was split equally among ${reward.winnerCount} surviving winner(s): ${reward.perWinner} token(s) each.`
                : `World Peace declared. No surviving winners were available for the ${reward.pool}-token reward pool.`,
          },
        ];
      }
      db.saveGameState(state);

      const now = new Date();
      game.phase = 'over';
      game.endReason = 'world_peace';
      game.phaseStartedAt = now.toISOString();
      game.phaseEndsAt = now.toISOString();
      game.locked = false;
      db.updateGame(game);

      this.log(
        'info',
        `Admin ended Game ${game.id} early with World Peace. ${reward.distributed} of ${reward.pool} token(s) distributed across ${reward.winnerCount} winner(s).`
      );

      return {
        success: true,
        game,
        distributed: reward.distributed,
        perPlayer: reward.perWinner,
      };
    } catch (err: any) {
      this.log(
        'error',
        `Failed to end game ${game.id} early: ${err?.message || err}`
      );
      db.unlockGame(game.id);
      return { success: false, error: err?.message || 'Failed to end game' };
    }
  }

  giveUp(playerId: string): {
    success: boolean;
    error?: string;
    game?: GameRecord;
    endReason?: GameRecord['endReason'];
  } {
    const game = db.getCurrentGame();
    if (!game) return { success: false, error: 'No active game found' };
    if (game.phase === 'over') {
      return { success: false, error: 'The game has already concluded.' };
    }
    if (game.currentDay === 0 || game.endReason === 'waiting_to_start') {
      return { success: false, error: 'The game has not started yet.' };
    }
    if (game.phase !== 'open') {
      return { success: false, error: 'Players can only give up during the open phase' };
    }

    const locked = db.lockGame(game.id);
    if (!locked) {
      return { success: false, error: 'Game is currently locked for processing' };
    }

    try {
      const state = db.getGameState(game.id, game.currentDay);
      if (!state) {
        throw new Error(`State for Day ${game.currentDay} does not exist`);
      }
      const snapshot = state.data.players[playerId];
      if (!snapshot || !snapshot.isAlive) {
        throw new Error('You are not an active participant in this game');
      }

      snapshot.health = 0;
      snapshot.isAlive = false;
      state.data.events = [
        ...(state.data.events ?? []),
        {
          id: uuidv4(),
          type: 'death',
          playerId,
          fromX: snapshot.x,
          fromY: snapshot.y,
          description: `${snapshot.username} gave up and was eliminated`,
        },
      ];
      db.setPlayerActionsForDay(game.id, game.currentDay, playerId, []);
      db.saveGameState(state);

      const participants = Object.values(state.data.players);
      const survivors = participants.filter((p) => p.isAlive);
      let endReason: GameRecord['endReason'] = null;
      if (survivors.length > 0 && survivors.every((p) => p.peaceVote === 'yes')) {
        endReason = 'world_peace';
      } else if (survivors.length === 0 || (participants.length > 1 && survivors.length === 1)) {
        endReason = 'last_player_standing';
      }

      const allPlayers = db.getAllPlayers();
      for (const p of allPlayers) {
        if (p.id === playerId) {
          p.stats.deaths += 1;
        }
        if (endReason && state.data.players[p.id]) {
          p.stats.gamesPlayed += 1;
          if (endReason === 'world_peace' && state.data.players[p.id].isAlive) {
            p.stats.worldPeaces += 1;
          }
          if (endReason === 'last_player_standing' && state.data.players[p.id].isAlive) {
            p.stats.lastOneStandings += 1;
          }
        }
        db.savePlayer(p);
      }

      if (endReason) {
        const winnerIds = survivors.map((p) => p.id);
        const reward = this.awardRewardTokens(game, winnerIds, endReason);
        if (endReason === 'world_peace' && reward.pool > 0) {
          state.data.events = [
            ...(state.data.events ?? []),
            {
              id: uuidv4(),
              type: 'world_peace',
              description:
                reward.winnerCount > 0
                  ? `World Peace declared. The ${reward.pool}-token reward pool was split equally among ${reward.winnerCount} surviving winner(s): ${reward.perWinner} token(s) each.`
                  : `World Peace declared. No surviving winners were available for the ${reward.pool}-token reward pool.`,
            },
          ];
          db.saveGameState(state);
        }

        const now = new Date();
        game.phase = 'over';
        game.endReason = endReason;
        game.phaseStartedAt = now.toISOString();
        game.phaseEndsAt = now.toISOString();
      }

      game.locked = false;
      db.updateGame(game);

      this.log(
        'info',
        `Player ${playerId} gave up during Game ${game.id}${endReason ? ` (ended: ${endReason})` : ''}.`
      );

      return { success: true, game, endReason };
    } catch (err: any) {
      this.log('error', `Failed to process give-up for game ${game.id}: ${err?.message || err}`);
      db.unlockGame(game.id);
      return { success: false, error: err?.message || 'Failed to give up' };
    }
  }

  /**
   * Resets game back to closed waiting state
   */
  resetToWaiting(): GameRecord {
    this.bootstrapInitialGame();
    return db.getCurrentGame()!;
  }
}

export const gameService = GameService.getInstance();
