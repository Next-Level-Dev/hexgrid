import React, { useEffect, useRef, useState } from 'react';
import {
  X,
  UserPlus,
  ShieldAlert,
  FastForward,
  RotateCcw,
  Copy,
  Check,
  Edit2,
  Lock,
  Terminal,
  Link,
  Play,
  Key,
  Handshake,
  AlertTriangle,
  Trash2,
} from 'lucide-react';
import { Player, GameRecord, BuildingType, ActionModeKey } from '../types/game';
import { useI18n } from '../i18n';
import {
  ALL_BUILDING_TYPES,
  ALL_ACTION_MODE_KEYS,
  ACTION_MODE_LABELS,
  DEFAULT_MAP_SIZE,
  DEFAULT_PLAYER_HEALTH,
  DEFAULT_REWARD_POOL,
  DEFAULT_NUKE_UNLOCK_DAY,
  MAP_SIZE_OPTIONS,
  PLAYER_HEALTH_OPTIONS,
  NUKE_UNLOCK_DAY_MAX,
  NUKE_UNLOCK_DAY_MIN,
  createDefaultActionModes,
  createDefaultBuildingConfig,
} from '../game/rules';

const BUILDING_LABELS: Record<BuildingType, string> = {
  mine: 'Mine',
  outpost: 'Outpost',
  silo: 'Nuclear Silo',
  bank: 'Bank',
  signal_blocker: 'Signal Jammer',
};

interface StartGameConfig {
  mapSize: number;
  playerHealth: number;
  rewardPool: number;
  enabledBuildings: Record<BuildingType, boolean>;
  enabledActionModes: Record<ActionModeKey, boolean>;
  nukeUnlockDay: number;
  participantIds: string[];
}

interface AdminPanelProps {
  isOpen: boolean;
  onClose: () => void;
  game: GameRecord | null;
  allPlayers: Player[];
  onPlayerUpdated: () => void;
  onResolveDay: () => void;
  onResetGame: () => void;
  onStartGame: (config: StartGameConfig) => void;
  onToggleBuilding: (buildingType: BuildingType, enabled: boolean) => void;
  onToggleActionMode: (modeKey: ActionModeKey, enabled: boolean) => void;
  onUpdateRewardPool: (rewardPool: number) => void;
  onUpdateNukeUnlockDay: (nukeUnlockDay: number) => void;
  onEndGameWorldPeace: () => void;
  isProcessing: boolean;
}

export const AdminPanel: React.FC<AdminPanelProps> = ({
  isOpen,
  onClose,
  game,
  allPlayers,
  onPlayerUpdated,
  onResolveDay,
  onResetGame,
  onStartGame,
  onToggleBuilding,
  onToggleActionMode,
  onUpdateRewardPool,
  onUpdateNukeUnlockDay,
  onEndGameWorldPeace,
  isProcessing,
}) => {
  const { t, language } = useI18n();
  const upper = (value: string) =>
    value.toLocaleUpperCase(language === 'tr' ? 'tr-TR' : 'en-US');
  // Create player form state
  const [newUsername, setNewUsername] = useState('');
  const [newAvatarUrl, setNewAvatarUrl] = useState('');
  const [createSuccessMsg, setCreateSuccessMsg] = useState<string | null>(null);
  const [createErrorMsg, setCreateErrorMsg] = useState<string | null>(null);
  const [isCreatingPlayer, setIsCreatingPlayer] = useState(false);

  // Auth link per player map: { [playerId]: { token: string; url: string; expiresAt: string } }
  const [authLinks, setAuthLinks] = useState<Record<string, { token: string; url: string; expiresAt: string }>>({});
  const [copiedPlayerId, setCopiedPlayerId] = useState<string | null>(null);
  const [generatingLinkForId, setGeneratingLinkForId] = useState<string | null>(null);
  const [deletingPlayerId, setDeletingPlayerId] = useState<string | null>(null);

  // Edit player state
  const [editingPlayerId, setEditingPlayerId] = useState<string | null>(null);
  const [editUsername, setEditUsername] = useState('');
  const [editAvatar, setEditAvatar] = useState('');
  const [isSavingEdit, setIsSavingEdit] = useState(false);

  // Audit logs
  const [auditLogs, setAuditLogs] = useState<Array<{ timestamp: string; level: string; message: string }>>([]);
  const [showLogs, setShowLogs] = useState(false);

  // Next-game settings
  const [startMapSize, setStartMapSize] = useState<number>(DEFAULT_MAP_SIZE);
  const [startPlayerHealth, setStartPlayerHealth] = useState<number>(DEFAULT_PLAYER_HEALTH);
  const [startRewardPool, setStartRewardPool] = useState<number>(DEFAULT_REWARD_POOL);
  const [activeRewardPool, setActiveRewardPool] = useState<number>(DEFAULT_REWARD_POOL);
  const [startNukeUnlockDay, setStartNukeUnlockDay] = useState<number>(DEFAULT_NUKE_UNLOCK_DAY);
  const [activeNukeUnlockDay, setActiveNukeUnlockDay] = useState<number>(DEFAULT_NUKE_UNLOCK_DAY);
  const [startBuildings, setStartBuildings] = useState<Record<BuildingType, boolean>>(
    createDefaultBuildingConfig()
  );
  const [startActionModes, setStartActionModes] = useState<Record<ActionModeKey, boolean>>(
    createDefaultActionModes()
  );
  const [startParticipantIds, setStartParticipantIds] = useState<string[]>(() =>
    allPlayers.map((p) => p.id)
  );
  const [startErrorMsg, setStartErrorMsg] = useState<string | null>(null);

  // Destructive actions use a 5s hold followed by a two-click confirmation.
  type DangerousAction = 'world_peace' | 'reset';
  const [holdProgress, setHoldProgress] = useState<number>(0);
  const [holdingAction, setHoldingAction] = useState<DangerousAction | null>(null);
  const [pendingAction, setPendingAction] = useState<DangerousAction | null>(null);
  const [confirmStep, setConfirmStep] = useState<number>(0);
  const holdIntervalRef = useRef<number | null>(null);

  const stopHold = () => {
    if (holdIntervalRef.current !== null) {
      window.clearInterval(holdIntervalRef.current);
      holdIntervalRef.current = null;
    }
    setHoldProgress(0);
    setHoldingAction(null);
  };

  useEffect(() => {
    return () => {
      if (holdIntervalRef.current !== null) {
        window.clearInterval(holdIntervalRef.current);
        holdIntervalRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!isOpen) {
      stopHold();
      setPendingAction(null);
      setConfirmStep(0);
    }
  }, [isOpen]);

  useEffect(() => {
    if (game && game.currentDay > 0 && game.phase !== 'over') {
      setActiveRewardPool(game.rewardPool);
      setActiveNukeUnlockDay(game.nukeUnlockDay);
    }
  }, [
    game?.id,
    game?.currentDay,
    game?.phase,
    game?.rewardPool,
    game?.nukeUnlockDay,
  ]);

  const knownPlayerIdsRef = useRef<string[]>(allPlayers.map((p) => p.id));
  useEffect(() => {
    const currentIds = allPlayers.map((p) => p.id);
    const knownIds = new Set(knownPlayerIdsRef.current);
    setStartParticipantIds((prev) => {
      const selected = new Set(prev);
      const next = currentIds.filter((id) => selected.has(id) || !knownIds.has(id));
      knownPlayerIdsRef.current = currentIds;
      if (next.length === prev.length && next.every((id, index) => id === prev[index])) {
        return prev;
      }
      return next;
    });
  }, [allPlayers]);

  if (!isOpen) return null;

  const isUnstarted = !game || game.currentDay === 0 || game.endReason === 'waiting_to_start';
  const isGameOver = game?.phase === 'over';
  const isStagingNextGame = isUnstarted || isGameOver;
  const activeBuildings = game?.enabledBuildings ?? createDefaultBuildingConfig();
  const shownBuildings = isStagingNextGame ? startBuildings : activeBuildings;
  const shownMapSize = isStagingNextGame ? startMapSize : game?.mapSize ?? DEFAULT_MAP_SIZE;
  const shownPlayerHealth = isStagingNextGame
    ? startPlayerHealth
    : game?.playerHealth ?? DEFAULT_PLAYER_HEALTH;
  const shownRewardPool = isStagingNextGame ? startRewardPool : activeRewardPool;
  const shownNukeUnlockDay = isStagingNextGame ? startNukeUnlockDay : activeNukeUnlockDay;
  const nukeUnlockDayChanged =
    !isStagingNextGame && activeNukeUnlockDay !== game?.nukeUnlockDay;
  const activeActionModes = game?.enabledActionModes ?? createDefaultActionModes();
  const shownActionModes = isStagingNextGame ? startActionModes : activeActionModes;

  const startHold = (action: DangerousAction) => {
    if (isProcessing || pendingAction || holdIntervalRef.current !== null) return;

    setHoldingAction(action);
    const startedAt = Date.now();
    holdIntervalRef.current = window.setInterval(() => {
      const progress = Math.min(100, ((Date.now() - startedAt) / 5000) * 100);
      setHoldProgress(progress);
      if (progress >= 100) {
        stopHold();
        setConfirmStep(0);
        setPendingAction(action);
      }
    }, 50);
  };

  const handleConfirmDangerous = () => {
    if (confirmStep === 0) {
      setConfirmStep(1);
      return;
    }
    const action = pendingAction;
    setPendingAction(null);
    setConfirmStep(0);
    if (action === 'world_peace') onEndGameWorldPeace();
    else if (action === 'reset') onResetGame();
  };

  const cancelDangerousPrompt = () => {
    setPendingAction(null);
    setConfirmStep(0);
  };

  const handleBuildingToggle = (type: BuildingType) => {
    if (isStagingNextGame) {
      setStartBuildings((prev) => ({ ...prev, [type]: !prev[type] }));
      return;
    }
    onToggleBuilding(type, !activeBuildings[type]);
  };

  const handleActionModeToggle = (modeKey: ActionModeKey) => {
    if (isStagingNextGame) {
      setStartActionModes((prev) => ({ ...prev, [modeKey]: !prev[modeKey] }));
      return;
    }
    onToggleActionMode(modeKey, !activeActionModes[modeKey]);
  };

  const handleCreatePlayer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newUsername.trim()) return;
    setIsCreatingPlayer(true);
    setCreateSuccessMsg(null);
    setCreateErrorMsg(null);

    try {
      const res = await fetch('/api/admin/players', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: newUsername.trim(),
          avatarUrl: newAvatarUrl.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (res.ok) {
        setCreateSuccessMsg(
          t('Player "{name}" created successfully.', { name: data.player.username })
        );
        setNewUsername('');
        setNewAvatarUrl('');
        onPlayerUpdated();
        setTimeout(() => setCreateSuccessMsg(null), 4000);
      } else {
        setCreateErrorMsg(data.error || t('Failed to create player'));
      }
    } catch (err: any) {
      setCreateErrorMsg(err.message || t('Error creating player'));
    } finally {
      setIsCreatingPlayer(false);
    }
  };

  const handleGenerateAuthLink = async (playerId: string) => {
    setGeneratingLinkForId(playerId);
    try {
      const res = await fetch(`/api/admin/players/${playerId}/auth-link`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await res.json();
      if (res.ok && data.invitation) {
        const fullUrl = `${window.location.origin}${data.invitation.inviteUrl}`;
        setAuthLinks((prev) => ({
          ...prev,
          [playerId]: {
            token: data.invitation.token,
            url: fullUrl,
            expiresAt: data.invitation.expiresAt,
          },
        }));
      } else {
        alert(data.error || t('Failed to generate reset link'));
      }
    } catch (err: any) {
      alert(err.message || t('Error generating reset link'));
    } finally {
      setGeneratingLinkForId(null);
    }
  };

  const handleUpdatePlayer = async (playerId: string) => {
    setIsSavingEdit(true);
    try {
      const res = await fetch(`/api/admin/players/${playerId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: editUsername.trim() || undefined,
          avatarUrl: editAvatar.trim() || undefined,
        }),
      });
      if (res.ok) {
        setEditingPlayerId(null);
        onPlayerUpdated();
      } else {
        const data = await res.json();
        alert(data.error || t('Failed to update player'));
      }
    } catch (err: any) {
      alert(err.message || t('Failed to update player'));
    } finally {
      setIsSavingEdit(false);
    }
  };

  const handleResetSessions = async (playerId: string) => {
    if (!confirm(t('Revoke all sessions for this player?'))) return;
    try {
      await fetch(`/api/admin/players/${playerId}/reset-sessions`, { method: 'POST' });
      alert(t('All sessions for player revoked.'));
    } catch (err) {
      console.error(err);
    }
  };

  const handleDeletePlayer = async (player: Player) => {
    if (
      !confirm(
        t('Delete operative "{name}"? This permanently removes the player.', {
          name: player.username,
        })
      )
    ) {
      return;
    }
    if (
      !confirm(
        t(
          'Are you absolutely sure? "{name}" and all their sessions/invites will be permanently deleted. This cannot be undone.',
          { name: player.username }
        )
      )
    ) {
      return;
    }

    setDeletingPlayerId(player.id);
    try {
      const res = await fetch(`/api/admin/players/${player.id}`, { method: 'DELETE' });
      const data = await res.json();
      if (res.ok) {
        onPlayerUpdated();
      } else {
        alert(data.error || t('Failed to delete player'));
      }
    } catch (err: any) {
      alert(err.message || t('Failed to delete player'));
    } finally {
      setDeletingPlayerId(null);
    }
  };

  const fetchAuditLogs = async () => {
    try {
      const res = await fetch('/api/admin/audit-logs');
      const data = await res.json();
      setAuditLogs(data.logs || []);
      setShowLogs(true);
    } catch (err) {
      console.error(err);
    }
  };

  const copyToClipboard = (text: string, playerId: string) => {
    navigator.clipboard.writeText(text);
    setCopiedPlayerId(playerId);
    setTimeout(() => setCopiedPlayerId(null), 2000);
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-2 md:p-4">
      <div className="bg-zinc-950 border border-zinc-800 rounded-2xl w-full max-w-2xl max-h-[92vh] overflow-y-auto p-3 md:p-5 flex flex-col gap-3 md:gap-5 shadow-2xl">
        {/* Modal Header */}
        <div className="flex items-center justify-between border-b border-zinc-800 pb-3">
          <div className="flex items-center gap-2">
            <ShieldAlert className="w-5 h-5 text-amber-400" />
            <h3 className="text-sm font-bold text-white uppercase tracking-wider">
              {t('ADMINISTRATIVE COMMAND CONSOLE')}
            </h3>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* 1. Game Lifecycle & Round Controls */}
        <div className="bg-zinc-900 border border-zinc-800 rounded-xl p-4 flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-bold uppercase tracking-wider text-amber-300">
              {t('Game Lifecycle & Operational Triggers')}
            </h4>
            <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-zinc-800 text-zinc-300 border border-zinc-700">
              {isUnstarted
                ? t('STATUS: CLOSED (UNSTARTED)')
                : t('STATUS: DAY {day} ({phase})', {
                    day: game?.currentDay ?? 0,
                    phase: upper(t(game?.phase ?? '')),
                  })}
            </span>
          </div>

          <p className="text-xs text-zinc-400">
            {isUnstarted
              ? t('The game is currently unstarted. When all operatives are provisioned, launch Day 1 to spawn all players.')
              : t('The game is active. Resolve the current day to calculate planned actions and advance to the next day, or reset back to unstarted.')}
          </p>

          {/* Per-game settings */}
          <div className="bg-zinc-950/60 border border-zinc-800 rounded-lg p-3 flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[11px] font-bold text-zinc-200">{t('Map Size')}</div>
                <div className="text-[10px] text-zinc-500">
                  {isStagingNextGame
                    ? t('Choose the board size for the next game.')
                    : t('Map size is fixed once the game has started.')}
                </div>
              </div>
              {isStagingNextGame ? (
                <select
                  value={startMapSize}
                  onChange={(e) => setStartMapSize(parseInt(e.target.value, 10))}
                  className="bg-zinc-950 border border-zinc-700 text-xs text-white rounded-lg px-2 py-1.5"
                >
                  {MAP_SIZE_OPTIONS.map((size) => (
                    <option key={size} value={size}>
                      {size} × {size}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="text-xs font-mono text-amber-300 bg-zinc-900 border border-zinc-700 rounded-lg px-2 py-1.5">
                  {shownMapSize} × {shownMapSize}
                </span>
              )}
            </div>

            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[11px] font-bold text-zinc-200">{t('Player Health')}</div>
                <div className="text-[10px] text-zinc-500">
                  {isStagingNextGame
                    ? t('Starting and maximum HP for every operative.')
                    : t('Health is fixed once the game has started.')}
                </div>
              </div>
              {isStagingNextGame ? (
                <select
                  value={startPlayerHealth}
                  onChange={(e) => setStartPlayerHealth(parseInt(e.target.value, 10))}
                  className="bg-zinc-950 border border-zinc-700 text-xs text-white rounded-lg px-2 py-1.5"
                >
                  {PLAYER_HEALTH_OPTIONS.map((health) => (
                    <option key={health} value={health}>
                      {health} HP
                    </option>
                  ))}
                </select>
              ) : (
                <span className="text-xs font-mono text-amber-300 bg-zinc-900 border border-zinc-700 rounded-lg px-2 py-1.5">
                  {shownPlayerHealth} HP
                </span>
              )}
            </div>

            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[11px] font-bold text-zinc-200">{t('Token Reward Pool')}</div>
                <div className="text-[10px] text-zinc-500">
                  {isStagingNextGame
                    ? t('Tokens split equally among surviving winners. Default: 100.')
                    : t('Editable mid-game. Split equally among survivors, rounded down.')}
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type="number"
                  min="0"
                  step="1"
                  value={shownRewardPool}
                  disabled={isProcessing}
                  onChange={(e) => {
                    const next = Math.max(0, parseInt(e.target.value, 10) || 0);
                    if (isStagingNextGame) setStartRewardPool(next);
                    else setActiveRewardPool(next);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !isStagingNextGame) {
                      onUpdateRewardPool(activeRewardPool);
                    }
                  }}
                  className="w-24 bg-zinc-950 border border-zinc-700 text-xs text-white rounded-lg px-2 py-1.5 text-right font-mono disabled:opacity-50"
                />
                {!isStagingNextGame && activeRewardPool !== game?.rewardPool && (
                  <button
                    type="button"
                    disabled={isProcessing}
                    onClick={() => onUpdateRewardPool(activeRewardPool)}
                    className="px-2 py-1.5 bg-amber-500 hover:bg-amber-400 text-zinc-950 text-[11px] font-bold rounded-lg disabled:opacity-50"
                  >
                    {t('Save')}
                  </button>
                )}
              </div>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[11px] font-bold text-zinc-200">{t('Nuke Unlock Day')}</div>
                <div className="text-[10px] text-zinc-500">
                  {isStagingNextGame
                    ? t('Nuclear launches are blocked before this day.')
                    : t('Editable mid-game. Already-planned launches are rechecked.')}
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type="number"
                  min={NUKE_UNLOCK_DAY_MIN}
                  max={NUKE_UNLOCK_DAY_MAX}
                  step="1"
                  value={shownNukeUnlockDay}
                  disabled={isProcessing}
                  onChange={(e) => {
                    const next = Math.max(
                      NUKE_UNLOCK_DAY_MIN,
                      Math.min(NUKE_UNLOCK_DAY_MAX, parseInt(e.target.value, 10) || NUKE_UNLOCK_DAY_MIN)
                    );
                    if (isStagingNextGame) setStartNukeUnlockDay(next);
                    else setActiveNukeUnlockDay(next);
                  }}
                  className="w-16 bg-zinc-950 border border-zinc-700 text-xs text-white rounded-lg px-2 py-1.5 text-right font-mono disabled:opacity-50"
                  title={t('First day nuclear strikes may be launched')}
                />
                {!isStagingNextGame && nukeUnlockDayChanged && (
                  <button
                    type="button"
                    disabled={isProcessing}
                    onClick={() => onUpdateNukeUnlockDay(activeNukeUnlockDay)}
                    className="px-2 py-1.5 bg-amber-500 hover:bg-amber-400 text-zinc-950 text-[11px] font-bold rounded-lg disabled:opacity-50"
                  >
                    {t('Save')}
                  </button>
                )}
              </div>
            </div>

            <div>
              <div className="text-[11px] font-bold text-zinc-200 mb-1">{t('Action Modes')}</div>
              <div className="grid grid-cols-2 gap-1.5">
                {ALL_ACTION_MODE_KEYS.map((modeKey) => (
                  <label
                    key={modeKey}
                    className="flex items-center gap-2 text-[11px] text-zinc-300 bg-zinc-900/70 border border-zinc-800 rounded-lg px-2 py-1.5 cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={shownActionModes[modeKey]}
                      disabled={isProcessing}
                      onChange={() => handleActionModeToggle(modeKey)}
                      className="accent-amber-500"
                    />
                    <span>{t(ACTION_MODE_LABELS[modeKey])}</span>
                  </label>
                ))}
              </div>
              <p className="text-[10px] text-zinc-500 mt-1">
                {t('Disabling a mode blocks both planning and resolution. Already-planned actions using that mode are cancelled.')}
              </p>
            </div>

            <div>
              <div className="text-[11px] font-bold text-zinc-200 mb-1">{t('Buildings')}</div>
              <div className="grid grid-cols-2 gap-1.5">
                {ALL_BUILDING_TYPES.map((type) => (
                  <label
                    key={type}
                    className="flex items-center gap-2 text-[11px] text-zinc-300 bg-zinc-900/70 border border-zinc-800 rounded-lg px-2 py-1.5 cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={shownBuildings[type]}
                      disabled={isProcessing}
                      onChange={() => handleBuildingToggle(type)}
                      className="accent-amber-500"
                    />
                    <span>{t(BUILDING_LABELS[type])}</span>
                  </label>
                ))}
              </div>
              <p className="text-[10px] text-zinc-500 mt-1">
                {t('Disabling a building blocks new construction and interactions with existing ones. Existing buildings stay on the map.')}
              </p>
            </div>
          </div>

          {isStagingNextGame && (
            <div className="bg-zinc-950/60 border border-zinc-800 rounded-xl p-3 flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-[11px] font-bold text-zinc-200">
                    {t('Participating Operatives ({count})', { count: startParticipantIds.length })}
                  </div>
                  <div className="text-[10px] text-zinc-500">
                    {t('Only selected operatives will spawn in the next game.')}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={isProcessing}
                    onClick={() => setStartParticipantIds(allPlayers.map((p) => p.id))}
                    className="px-2 py-1 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-[10px] font-bold rounded disabled:opacity-40"
                  >
                    {t('Select All')}
                  </button>
                  <button
                    type="button"
                    disabled={isProcessing}
                    onClick={() => setStartParticipantIds([])}
                    className="px-2 py-1 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-[10px] font-bold rounded disabled:opacity-40"
                  >
                    {t('Clear All')}
                  </button>
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-40 overflow-y-auto scrollbar-thin">
                {allPlayers.map((p) => (
                  <label
                    key={p.id}
                    className="flex items-center gap-2 text-[11px] text-zinc-300 bg-zinc-900/70 border border-zinc-800 rounded-lg px-2 py-1.5 cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={startParticipantIds.includes(p.id)}
                      disabled={isProcessing}
                      onChange={() =>
                        setStartParticipantIds((prev) =>
                          prev.includes(p.id)
                            ? prev.filter((id) => id !== p.id)
                            : [...prev, p.id]
                        )
                      }
                      className="accent-amber-500"
                    />
                    <span className="truncate">{p.username}</span>
                    {p.isAdmin && <span className="text-[9px] text-amber-400">[ADMIN]</span>}
                  </label>
                ))}
              </div>
            </div>
          )}

          {startErrorMsg && (
            <div className="text-xs text-red-400 bg-red-950/60 p-2 rounded-lg border border-red-800">
              {startErrorMsg}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {/* Start Game Button (if unstarted or game over) */}
            {(isUnstarted || isGameOver) && (
              <button
                disabled={isProcessing}
                onClick={() => {
                  if (startParticipantIds.length === 0) {
                    setStartErrorMsg(t('Select at least one operative before launching.'));
                    return;
                  }
                  setStartErrorMsg(null);
                  onStartGame({
                    mapSize: startMapSize,
                    playerHealth: startPlayerHealth,
                    rewardPool: startRewardPool,
                    enabledBuildings: startBuildings,
                    enabledActionModes: startActionModes,
                    nukeUnlockDay: startNukeUnlockDay,
                    participantIds: startParticipantIds,
                  });
                }}
                className="min-h-11 px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-zinc-950 font-bold text-xs uppercase tracking-wider rounded-lg flex items-center gap-1.5 disabled:opacity-40"
              >
                <Play className="w-4 h-4 fill-zinc-950" />
                {isProcessing
                  ? t('Starting...')
                  : startParticipantIds.length === 1
                    ? t('Launch Game (Spawn 1 Operative)')
                    : t('Launch Game (Spawn {count} Operatives)', {
                        count: startParticipantIds.length,
                      })}
              </button>
            )}

            {/* Resolve Current Day Button (only during the open phase) */}
            {!isUnstarted && !isGameOver && game?.phase === 'open' && (
              <button
                disabled={isProcessing}
                onClick={onResolveDay}
                className="min-h-11 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs uppercase tracking-wider rounded-lg flex items-center gap-1.5 disabled:opacity-40"
                title={t("Instantly calculates today's planned actions and advances to the next day. The timer stays the same — the new day still ends at its scheduled UTC boundary.")}
              >
                <FastForward className="w-4 h-4 fill-white" />
                {isProcessing ? t('Resolving Day...') : t('Resolve Current Day')}
              </button>
            )}

            {/* End the game early with World Peace (5s hold + double confirmation) */}
            {!isUnstarted && !isGameOver && (
              <button
                type="button"
                disabled={isProcessing}
                onPointerDown={() => startHold('world_peace')}
                onPointerUp={stopHold}
                onPointerLeave={stopHold}
                onPointerCancel={stopHold}
                onContextMenu={(e) => e.preventDefault()}
                title={t('Hold for 5 seconds, then confirm twice. Ends the game and splits tokens equally among surviving winners.')}
                className="relative overflow-hidden min-h-11 px-4 py-2 bg-red-950 hover:bg-red-900 text-red-200 font-bold text-xs uppercase tracking-wider rounded-lg border border-red-700/70 flex items-center gap-1.5 disabled:opacity-40 select-none touch-none"
              >
                <span
                  className="absolute inset-y-0 left-0 bg-red-600/60 transition-[width] duration-75"
                  style={{ width: holdingAction === 'world_peace' ? `${holdProgress}%` : '0%' }}
                />
                <span className="relative z-10 grid items-center justify-items-start">
                  <span
                    className="invisible col-start-1 row-start-1 flex items-center gap-1.5 whitespace-nowrap"
                    aria-hidden="true"
                  >
                    <Handshake className="w-4 h-4" />
                    {t('Hold 5s: World Peace')}
                  </span>
                  <span
                    className="invisible col-start-1 row-start-1 flex items-center gap-1.5 whitespace-nowrap"
                    aria-hidden="true"
                  >
                    <Handshake className="w-4 h-4" />
                    {t('Hold... {percent}%', { percent: 100 })}
                  </span>
                  <span className="col-start-1 row-start-1 flex items-center gap-1.5 whitespace-nowrap">
                    <Handshake className="w-4 h-4" />
                    {holdingAction === 'world_peace' && holdProgress > 0
                      ? t('Hold... {percent}%', { percent: Math.floor(holdProgress) })
                      : t('Hold 5s: World Peace')}
                  </span>
                </span>
              </button>
            )}

            {/* Reset to unstarted state (5s hold + double confirmation) */}
            {!isUnstarted && (
              <button
                type="button"
                disabled={isProcessing}
                onPointerDown={() => startHold('reset')}
                onPointerUp={stopHold}
                onPointerLeave={stopHold}
                onPointerCancel={stopHold}
                onContextMenu={(e) => e.preventDefault()}
                title={t('Hold for 5 seconds, then confirm twice. Cancels the whole current game and returns to the closed waiting state.')}
                className="relative overflow-hidden min-h-11 px-4 py-2 bg-red-950 hover:bg-red-900 text-red-200 font-bold text-xs uppercase tracking-wider rounded-lg border border-red-700/70 flex items-center gap-1.5 disabled:opacity-40 select-none touch-none"
              >
                <span
                  className="absolute inset-y-0 left-0 bg-red-600/60 transition-[width] duration-75"
                  style={{ width: holdingAction === 'reset' ? `${holdProgress}%` : '0%' }}
                />
                <span className="relative z-10 grid items-center justify-items-start">
                  <span
                    className="invisible col-start-1 row-start-1 flex items-center gap-1.5 whitespace-nowrap"
                    aria-hidden="true"
                  >
                    <RotateCcw className="w-4 h-4" />
                    {t('Hold 5s: Reset Game')}
                  </span>
                  <span
                    className="invisible col-start-1 row-start-1 flex items-center gap-1.5 whitespace-nowrap"
                    aria-hidden="true"
                  >
                    <RotateCcw className="w-4 h-4" />
                    {t('Hold... {percent}%', { percent: 100 })}
                  </span>
                  <span className="col-start-1 row-start-1 flex items-center gap-1.5 whitespace-nowrap">
                    <RotateCcw className="w-4 h-4" />
                    {holdingAction === 'reset' && holdProgress > 0
                      ? t('Hold... {percent}%', { percent: Math.floor(holdProgress) })
                      : t('Hold 5s: Reset Game')}
                  </span>
                </span>
              </button>
            )}

            <button
              onClick={fetchAuditLogs}
              className="px-3 py-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-xs font-semibold rounded-lg border border-zinc-700 flex items-center gap-1.5"
            >
              <Terminal className="w-4 h-4" />
              {t('View Logs')}
            </button>
          </div>
        </div>

        {/* Audit Logs Viewer */}
        {showLogs && (
          <div className="bg-zinc-900/90 border border-zinc-800 rounded-xl p-3 flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-zinc-300">{t('Audit & Failure Logs')}</span>
              <button
                onClick={() => setShowLogs(false)}
                className="text-xs text-zinc-400 hover:text-white"
              >
                {t('Close Logs')}
              </button>
            </div>
            <div className="bg-zinc-950 p-2 rounded-lg max-h-40 overflow-y-auto font-mono text-[10px] text-zinc-400 space-y-1">
              {auditLogs.map((l, i) => (
                <div key={i} className={l.level === 'error' ? 'text-red-400' : 'text-zinc-400'}>
                  [{l.timestamp.slice(11, 19)}] {l.message}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Destructive Action Confirmation: YES must be clicked twice */}
        {pendingAction && (
          <div className="fixed inset-0 z-[60] bg-black/85 backdrop-blur-sm flex items-center justify-center p-4">
            <div className="bg-zinc-950 border border-red-700/70 rounded-2xl w-full max-w-md p-5 flex flex-col gap-4 shadow-2xl">
              <div className="flex items-center gap-2 text-red-400">
                <AlertTriangle className="w-5 h-5" />
                <h3 className="text-sm font-bold uppercase tracking-wider">
                  {pendingAction === 'world_peace'
                    ? t('End Game In World Peace?')
                    : t('Cancel The Whole Game?')}
                </h3>
              </div>
              {pendingAction === 'world_peace' ? (
                <p className="text-xs text-zinc-300 leading-relaxed">
                  {t('This immediately ends the current game. The reward pool of')}{' '}
                  <span className="font-mono font-bold text-amber-300">
                    {t('{count} tokens', { count: game?.rewardPool ?? DEFAULT_REWARD_POOL })}
                  </span>{' '}
                  {t('will be split equally among surviving winners, rounded down, and the game will be marked as finished.')}
                </p>
              ) : (
                <p className="text-xs text-zinc-300 leading-relaxed">
                  {t('This button cancels the entire current game and returns the server to the closed waiting state. Player accounts, token balances, and career stats are preserved, but the current match cannot be resumed and must be launched again from Day 1.')}
                </p>
              )}
              <p className="text-[11px] text-red-300 bg-red-950/60 border border-red-800 rounded-lg p-2">
                {t('This cannot be undone. You must click')}{' '}
                <span className="font-bold">{t('YES')}</span> {t('twice to confirm.')}
              </p>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={cancelDangerousPrompt}
                  className="px-3 py-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-xs font-semibold rounded-lg border border-zinc-700"
                >
                  {t('Cancel')}
                </button>
                <button
                  type="button"
                  onClick={handleConfirmDangerous}
                  disabled={isProcessing}
                  className={`px-4 py-2 text-xs font-bold uppercase tracking-wider rounded-lg disabled:opacity-50 ${
                    confirmStep === 0
                      ? 'bg-red-600 hover:bg-red-500 text-white'
                      : 'bg-amber-500 hover:bg-amber-400 text-zinc-950'
                  }`}
                >
                  {confirmStep === 0 ? t('Yes') : t('Yes — Click Again')}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 2. Create Player Section ONLY for creating new players */}
        <form onSubmit={handleCreatePlayer} className="bg-zinc-900 border border-zinc-800 rounded-xl p-4 flex flex-col gap-3">
          <h4 className="text-xs font-bold uppercase tracking-wider text-white flex items-center gap-1.5">
            <UserPlus className="w-4 h-4 text-emerald-400" />
            {t('Create New Operative')}
          </h4>
          <p className="text-xs text-zinc-400">
            {t('Registers a new operative in the database. Generating password reset links and profile editing can be done for any existing player below.')}
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-[11px] text-zinc-400 block mb-1">
                {t('Operative Codename *')}
              </label>
              <input
                type="text"
                required
                value={newUsername}
                onChange={(e) => setNewUsername(e.target.value)}
                placeholder={t('e.g. Ghost_01')}
                className="w-full bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-1.5 text-xs text-white"
              />
            </div>
            <div>
              <label className="text-[11px] text-zinc-400 block mb-1">
                {t('Avatar Image URL (Optional)')}
              </label>
              <input
                type="text"
                value={newAvatarUrl}
                onChange={(e) => setNewAvatarUrl(e.target.value)}
                placeholder={t('https://... or leave blank for auto')}
                className="w-full bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-1.5 text-xs text-white"
              />
            </div>
          </div>

          <div className="flex items-center justify-between gap-3">
            <p className="text-[11px] text-zinc-500 max-w-[280px]">
              {t('Admin accounts are provisioned by the server. New players never receive administrator rights.')}
            </p>

            <button
              type="submit"
              disabled={isCreatingPlayer}
              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs uppercase tracking-wider rounded-lg shadow disabled:opacity-50"
            >
              {isCreatingPlayer ? t('Creating...') : t('Create Player')}
            </button>
          </div>

          {createSuccessMsg && (
            <div className="text-xs text-emerald-400 bg-emerald-950/60 p-2 rounded-lg border border-emerald-800">
              {createSuccessMsg}
            </div>
          )}

          {createErrorMsg && (
            <div className="text-xs text-red-400 bg-red-950/60 p-2 rounded-lg border border-red-800">
              {createErrorMsg}
            </div>
          )}
        </form>

        {/* 3. Manage Existing Players & Generate Password Reset Links */}
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-400">
              {t('Registered Operatives ({count})', { count: allPlayers.length })}
            </h4>
            <span className="text-[11px] text-zinc-500">
              {t('Generate reset links or edit profiles for any player')}
            </span>
          </div>

          <div className="flex flex-col gap-2 max-h-72 overflow-y-auto scrollbar-thin">
            {allPlayers.map((p) => {
              const isEditing = editingPlayerId === p.id;
              const linkInfo = authLinks[p.id];
              const isGenerating = generatingLinkForId === p.id;

              return (
                <div
                  key={p.id}
                  className="flex flex-col p-3 rounded-xl bg-zinc-900 border border-zinc-800 text-xs gap-2"
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2.5">
                      <img
                        src={p.avatarUrl}
                        alt={p.username}
                        className="w-9 h-9 rounded-lg bg-zinc-800 object-cover border border-zinc-700"
                      />
                      <div>
                        {isEditing ? (
                          <div className="flex flex-col gap-1.5">
                            <div className="flex items-center gap-2">
                              <input
                                type="text"
                                value={editUsername}
                                onChange={(e) => setEditUsername(e.target.value)}
                                placeholder={t('Codename')}
                                className="bg-zinc-950 border border-zinc-700 rounded px-2 py-1 text-xs text-white"
                              />
                              <input
                                type="text"
                                value={editAvatar}
                                onChange={(e) => setEditAvatar(e.target.value)}
                                placeholder={t('Avatar URL')}
                                className="bg-zinc-950 border border-zinc-700 rounded px-2 py-1 text-xs text-white w-48"
                              />
                            </div>
                            <div className="flex items-center gap-2">
                              <button
                                onClick={() => handleUpdatePlayer(p.id)}
                                disabled={isSavingEdit}
                                className="px-2 py-0.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded text-[11px] font-bold"
                              >
                                {isSavingEdit ? t('Saving...') : t('Save Profile')}
                              </button>
                              <button
                                onClick={() => setEditingPlayerId(null)}
                                className="px-2 py-0.5 bg-zinc-800 text-zinc-300 rounded text-[11px]"
                              >
                                {t('Cancel')}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <div className="flex items-center gap-1.5 font-semibold text-zinc-200">
                              <span>{p.username}</span>
                              {p.isAdmin && <span className="text-[10px] text-amber-400 font-bold">[ADMIN]</span>}
                              {!p.isAlive && !isUnstarted && (
                                <span className="text-[10px] bg-red-950 text-red-400 px-1 rounded font-bold">
                                  {t('ELIMINATED')}
                                </span>
                              )}
                            </div>
                            <div className="text-[10px] text-zinc-400 font-mono">
                              {t('ID: {id}... | Played: {played} | World Peace: {peace} | Last One: {last} | Deaths: {deaths} | Tokens: {tokens}', {
                                id: p.id.slice(0, 8),
                                played: p.stats.gamesPlayed,
                                peace: p.stats.worldPeaces,
                                last: p.stats.lastOneStandings,
                                deaths: p.stats.deaths,
                                tokens: p.tokens,
                              })}
                            </div>
                          </>
                        )}
                      </div>
                    </div>

                    {!isEditing && (
                      <div className="flex items-center gap-1.5">
                        {/* Generate Password Reset Link (admin password is env-only) */}
                        {p.isAdmin ? (
                          <span
                            className="px-2.5 py-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-500 text-xs font-semibold flex items-center gap-1"
                            title={t('The admin password is set with ADMIN_PASSWORD in the server .env file')}
                          >
                            <Key className="w-3.5 h-3.5" />
                            <span>{t('Env only')}</span>
                          </span>
                        ) : (
                          <button
                            onClick={() => handleGenerateAuthLink(p.id)}
                            disabled={isGenerating}
                            className="px-2.5 py-1.5 rounded-lg bg-emerald-950/70 border border-emerald-700/60 hover:bg-emerald-900 text-emerald-300 text-xs font-semibold flex items-center gap-1"
                            title={t('Generate one-time password reset link')}
                          >
                            <Key className="w-3.5 h-3.5" />
                            <span>{isGenerating ? t('Generating...') : t('Reset Link')}</span>
                          </button>
                        )}

                        {/* Edit Profile Button */}
                        <button
                          onClick={() => {
                            setEditingPlayerId(p.id);
                            setEditUsername(p.username);
                            setEditAvatar(p.avatarUrl);
                          }}
                          className="p-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-300 border border-zinc-700"
                          title={t('Edit Player Profile')}
                        >
                          <Edit2 className="w-3.5 h-3.5" />
                        </button>

                        {/* Revoke Sessions */}
                        <button
                          onClick={() => handleResetSessions(p.id)}
                          className="p-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-red-400 border border-zinc-700"
                          title={t('Revoke Player Sessions')}
                        >
                          <Lock className="w-3.5 h-3.5" />
                        </button>

                        {/* Delete Player (admin accounts are server-provisioned) */}
                        {!p.isAdmin && (
                          <button
                            onClick={() => handleDeletePlayer(p)}
                            disabled={deletingPlayerId === p.id}
                            className="p-1.5 rounded-lg bg-zinc-800 hover:bg-red-950 text-red-400 border border-zinc-700 disabled:opacity-50"
                            title={t('Delete Player')}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Render generated password reset link if available */}
                  {linkInfo && (
                    <div className="mt-1 bg-zinc-950 border border-emerald-500/40 rounded-lg p-2 flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[10px] text-emerald-400 font-bold uppercase">
                        <span>
                          {t('One-Time Password Reset Link for {name}:', { name: p.username })}
                        </span>
                        <span className="text-zinc-500 font-normal">{t('Valid for 7 days')}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          readOnly
                          value={linkInfo.url}
                          className="w-full bg-zinc-900 border border-zinc-800 rounded px-2 py-1 text-xs text-zinc-300 font-mono"
                        />
                        <button
                          type="button"
                          onClick={() => copyToClipboard(linkInfo.url, p.id)}
                          className="px-3 py-1 bg-emerald-600 hover:bg-emerald-500 text-white text-xs rounded font-bold flex items-center gap-1 shrink-0 shadow"
                        >
                          {copiedPlayerId === p.id ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                          {copiedPlayerId === p.id ? t('Copied') : t('Copy Link')}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};
