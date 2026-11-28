import React, { useState, useRef, useEffect, useLayoutEffect, forwardRef, useImperativeHandle } from 'react';
import { Maximize2, ZoomIn, ZoomOut, Crosshair, Footprints, Eye, EyeOff } from 'lucide-react';
import {
  ActionData,
  ActionMode,
  Building,
  BuildingType,
  GameStateData,
  Player,
} from '../types/game';
import {
  GAME_RULES,
  DEFAULT_PLAYER_HEALTH,
  NUKE_BLAST_OFFSETS,
  getBankClaimValue,
  isSquareInPlayerRange,
  isTileNukeBlocked,
} from '../game/rules';
import { ParticleLayer } from './ParticleLayer';
import { useI18n } from '../i18n';

type GridPlayer = GameStateData['players'][string];

interface ActiveFx {
  type: string;
  fromX?: number;
  fromY?: number;
  toX?: number;
  toY?: number;
  targetX?: number;
  targetY?: number;
  amount?: number;
  damage?: number;
  description?: string;
}

const BUILDING_ICON_SRC: Record<BuildingType, string> = {
  mine: '/assets/buildings/mine.svg',
  outpost: '/assets/buildings/outpost.svg',
  silo: '/assets/buildings/silo.svg',
  bank: '/assets/buildings/bank.svg',
  signal_blocker: '/assets/buildings/signal-blocker.svg',
};

const SILO_STAGE_ICON_SRC: Record<1 | 2, string> = {
  1: '/assets/buildings/silo-scaffold-1.svg',
  2: '/assets/buildings/silo-scaffold-2.svg',
};

const MINE_EXPLOSION_GIF = '/assets/explosions/mine.gif';
const NUKE_EXPLOSION_GIF = '/assets/explosions/nuke.gif';
const EXPLOSION_DURATION_MS = 1500;

// Preload explosion GIFs so they play instantly on the first detonation.
if (typeof window !== 'undefined') {
  for (const src of [MINE_EXPLOSION_GIF, NUKE_EXPLOSION_GIF]) {
    const img = new Image();
    img.src = src;
  }
}

interface Explosion {
  id: number;
  kind: 'mine' | 'nuke';
  x: number;
  y: number;
}

export interface TileBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface GridMapHandle {
  focusOnArea: (bounds: TileBounds, options?: { paddingTiles?: number }) => void;
}

interface GridMapProps {
  state: GameStateData | null;
  currentPlayer: Player | null;
  selectedActionType?: string | null;
  selectedActionMode?: ActionMode | null;
  nukeUnlockDay?: number;
  currentDay?: number;
  onTileClick: (x: number, y: number) => void;
  onSelectSilo?: (silo: Building) => void;
  selectedNukeSiloId?: string | null;
  selectedTile: { x: number; y: number } | null;
  activeFx?: ActiveFx | null;
  isGameOver?: boolean;
  ghostPosition?: { x: number; y: number } | null;
  showMyRange?: boolean;
  flashTile?: { x: number; y: number; kind: 'valid' | 'invalid' } | null;
  mapSize: number;
  maxHealth?: number;
  playersOverride?: Record<string, GridPlayer> | null;
  buildingsOverride?: (Building & { animationPhase?: 'fade-in' | 'fade-out' })[] | null;
  inspectPlayerId?: string | null;
  plannedActions?: ActionData[];
  isPlayback?: boolean;
  topInset?: number;
}

export const GridMap = forwardRef<GridMapHandle, GridMapProps>(({
  state,
  currentPlayer,
  selectedActionType,
  selectedActionMode = null,
  nukeUnlockDay = 1,
  currentDay = 1,
  onTileClick,
  onSelectSilo,
  selectedNukeSiloId = null,
  selectedTile,
  activeFx,
  isGameOver = false,
  ghostPosition = null,
  showMyRange = true,
  flashTile = null,
  mapSize,
  maxHealth = DEFAULT_PLAYER_HEALTH,
  playersOverride = null,
  buildingsOverride = null,
  inspectPlayerId = null,
  plannedActions = [],
  isPlayback = false,
  topInset = 0,
}, ref) => {
  const { t, language } = useI18n();
  const upper = (value: string) =>
    value.toLocaleUpperCase(language === 'tr' ? 'tr-TR' : 'en-US');
  const [zoom, setZoom] = useState(1);
  const [smoothZoom, setSmoothZoom] = useState(true);
  const [showOwnMines, setShowOwnMines] = useState(true);
  const [hoverCoord, setHoverCoord] = useState<{ x: number; y: number } | null>(null);
  const [hoveredPlayerId, setHoveredPlayerId] = useState<string | null>(null);
  const [zoomedPlayerId, setZoomedPlayerId] = useState<string | null>(null);
  const [explosions, setExplosions] = useState<Explosion[]>([]);

  useEffect(() => {
    if (isPlayback) {
      setHoverCoord(null);
      setHoveredPlayerId(null);
      setZoomedPlayerId(null);
    }
  }, [isPlayback]);
  const containerRef = useRef<HTMLDivElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  // Pending zoom anchor (viewport point + content fraction to keep in place)
  const anchorRef = useRef<{ px: number; py: number; fx: number; fy: number } | null>(null);
  const focusTargetRef = useRef<{ x: number; y: number } | null>(null);
  // Active mouse-drag pan state (desktop)
  const dragRef = useRef<{
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
    moved: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const [isPanning, setIsPanning] = useState(false);
  const hasCenteredRef = useRef(false);
  const explosionIdRef = useRef(0);
  const explosionTimersRef = useRef<number[]>([]);

  const GRID_SIZE = mapSize;
  const CELL_SIZE = 36; // px per cell
  const PAN_MARGIN = 1200;

  // Natural (unscaled) grid canvas size: coordinate labels gutter plus board.
  const LABELS_LEFT = 28; // ml-7 column-label gutter (matches row labels 24px + mr-1)
  const LABELS_TOP = 18; // 14px column-label row (h-3.5) + mb-1
  const CONTENT_W = LABELS_LEFT + GRID_SIZE * CELL_SIZE;
  const CONTENT_H = LABELS_TOP + GRID_SIZE * CELL_SIZE;

  // Map entities lookup
  const playerRecord = playersOverride ?? state?.players;
  const playersByCoord: Record<string, any> = {};
  if (playerRecord) {
    Object.values(playerRecord).forEach((p) => {
      if (p.isAlive) {
        playersByCoord[`${p.x},${p.y}`] = p;
      }
    });
  }

  const hasOwnMines =
    !!currentPlayer &&
    !!state?.buildings?.some(
      (b) => b.type === 'mine' && b.ownerId === currentPlayer.id
    );

  const buildingsByCoord: Record<string, (Building & { animationPhase?: 'fade-in' | 'fade-out' })[]> = {};
  const sourceBuildings = buildingsOverride ?? state?.buildings ?? [];
  if (sourceBuildings) {
    sourceBuildings.forEach((b) => {
      if (b.type === 'mine' && b.ownerId === currentPlayer?.id && !showOwnMines && !isPlayback) {
        return;
      }
      const key = `${b.x},${b.y}`;
      if (!buildingsByCoord[key]) buildingsByCoord[key] = [];
      buildingsByCoord[key].push(b);
    });
  }

  // Planned (queued, unresolved) actions keyed by target tile for ghost markers
  const plannedByCoord: Record<string, ActionData[]> = {};
  plannedActions.forEach((a) => {
    if (a.x === undefined || a.y === undefined) return;
    const key = `${a.x},${a.y}`;
    if (!plannedByCoord[key]) plannedByCoord[key] = [];
    plannedByCoord[key].push(a);
  });

  // Player whose range is being inspected — via tap on the map (hoveredPlayerId)
  // or via the roster (inspectPlayerId).
  const effectiveInspectId = hoveredPlayerId ?? inspectPlayerId;
  const hoveredPlayer =
    effectiveInspectId && state?.players ? state.players[effectiveInspectId] : null;

  // Actual position vs. projected (ghost) position after queued moves
  const actualPlayerPos = currentPlayer ? { x: currentPlayer.x, y: currentPlayer.y } : null;
  const effectivePlayerPos = ghostPosition || actualPlayerPos;

  const isRangedAttack =
    selectedActionType === 'attack' && selectedActionMode !== 'out_of_range';
  const isRangedTransfer =
    selectedActionType === 'send_points' && selectedActionMode !== 'out_of_range';
  const isOutOfRangeAttack =
    selectedActionType === 'attack' && selectedActionMode === 'out_of_range';
  const isRangeAction = isRangedAttack || isRangedTransfer || selectedActionType === 'build';
  const isGhostRangeAction = isRangedAttack;
  const isMoveAction = selectedActionType === 'move';
  const isNukeAction = selectedActionType === 'launch_nuke';
  const isNukeLocked = isNukeAction && currentDay < nukeUnlockDay;
  const hasActiveAction = Boolean(selectedActionType);

  // Zoom anchored to a viewport point (cursor / pinch midpoint / view center)
  // so the content under that point stays put while the scale changes.
  const setZoomAnchored = (
    nextZoom: number,
    clientX?: number,
    clientY?: number,
    smooth = true
  ) => {
    const container = containerRef.current;
    const wrapper = wrapperRef.current;
    const clamped = Math.min(2.5, Math.max(0.4, nextZoom));
    setSmoothZoom(smooth);
    if (!container || !wrapper) {
      setZoom(clamped);
      return;
    }
    const cRect = container.getBoundingClientRect();
    const wRect = wrapper.getBoundingClientRect();
    const px = clientX !== undefined ? clientX - cRect.left : cRect.width / 2;
    const py = clientY !== undefined ? clientY - cRect.top : cRect.height / 2;
    const fx = wRect.width > 0 ? (px - (wRect.left - cRect.left)) / wRect.width : 0.5;
    const fy = wRect.height > 0 ? (py - (wRect.top - cRect.top)) / wRect.height : 0.5;
    anchorRef.current = {
      px,
      py,
      fx: Math.min(1, Math.max(0, fx)),
      fy: Math.min(1, Math.max(0, fy)),
    };
    setZoom(clamped);
  };

  // After a zoom re-render, shift the scroll offsets so the anchored content
  // fraction lands back under the same viewport point.
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    anchorRef.current = null;
    if (!anchor) return;
    const container = containerRef.current;
    const wrapper = wrapperRef.current;
    if (!container || !wrapper) return;
    const cRect = container.getBoundingClientRect();
    const wRect = wrapper.getBoundingClientRect();
    const curX = wRect.left - cRect.left + anchor.fx * wRect.width;
    const curY = wRect.top - cRect.top + anchor.fy * wRect.height;
    container.scrollLeft += curX - anchor.px;
    container.scrollTop += curY - anchor.py;
  }, [zoom]);

  const centerMap = () => {
    const container = containerRef.current;
    const wrapper = wrapperRef.current;
    if (!container || !wrapper) return;
    const cRect = container.getBoundingClientRect();
    const wRect = wrapper.getBoundingClientRect();
    const targetX = container.clientWidth / 2;
    const targetY = topInset + (container.clientHeight - topInset) / 2;
    container.scrollLeft += wRect.left - cRect.left + wRect.width / 2 - targetX;
    container.scrollTop += wRect.top - cRect.top + wRect.height / 2 - targetY;
  };

  useLayoutEffect(() => {
    if (hasCenteredRef.current) return;
    const frame = window.requestAnimationFrame(() => {
      centerMap();
      hasCenteredRef.current = true;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [topInset]);

  const focusOnArea = (
    bounds: TileBounds,
    options: { paddingTiles?: number } = {}
  ) => {
    const container = containerRef.current;
    if (!container) return;

    const padding = Math.max(0, options.paddingTiles ?? 2);
    const minX = Math.max(1, Math.min(bounds.minX, bounds.maxX) - padding);
    const maxX = Math.min(GRID_SIZE, Math.max(bounds.minX, bounds.maxX) + padding);
    const minY = Math.max(1, Math.min(bounds.minY, bounds.maxY) - padding);
    const maxY = Math.min(GRID_SIZE, Math.max(bounds.minY, bounds.maxY) + padding);

    const left = LABELS_LEFT + (minX - 1) * CELL_SIZE;
    const right = LABELS_LEFT + maxX * CELL_SIZE;
    const top = LABELS_TOP + (minY - 1) * CELL_SIZE;
    const bottom = LABELS_TOP + maxY * CELL_SIZE;
    const width = Math.max(CELL_SIZE, right - left);
    const height = Math.max(CELL_SIZE, bottom - top);
    const usableWidth = Math.max(180, container.clientWidth - 48);
    const usableHeight = Math.max(180, container.clientHeight - topInset - 48);
    const nextZoom = Math.max(
      0.25,
      Math.min(2.5, usableWidth / width, usableHeight / height)
    );

    focusTargetRef.current = {
      x: ((left + right) / 2) * nextZoom,
      y: ((top + bottom) / 2) * nextZoom,
    };
    zoomRef.current = nextZoom;
    setSmoothZoom(false);
    setZoom(nextZoom);

    window.requestAnimationFrame(() => {
      const target = focusTargetRef.current;
      focusTargetRef.current = null;
      const els = containerRef.current;
      const wrapper = wrapperRef.current;
      if (!target || !els || !wrapper) return;
      const cRect = els.getBoundingClientRect();
      const wRect = wrapper.getBoundingClientRect();
      els.scrollLeft += wRect.left - cRect.left + target.x - els.clientWidth / 2;
      els.scrollTop +=
        wRect.top - cRect.top + target.y - (topInset + (els.clientHeight - topInset) / 2);
    });
  };

  useImperativeHandle(ref, () => ({ focusOnArea }), [focusOnArea]);

  // Desktop: mouse wheel zooms the map, anchored at the cursor.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
      setZoomAnchored(zoomRef.current * factor, e.clientX, e.clientY, false);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // Desktop: drag-to-pan the grid viewport.
  const handleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const el = containerRef.current;
    if (!el) return;
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      scrollLeft: el.scrollLeft,
      scrollTop: el.scrollTop,
      moved: false,
    };
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    const drag = dragRef.current;
    const el = containerRef.current;
    if (!drag || !el) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 5) return;
    if (!drag.moved) {
      drag.moved = true;
      setIsPanning(true);
    }
    el.scrollLeft = drag.scrollLeft - dx;
    el.scrollTop = drag.scrollTop - dy;
  };

  const endDrag = () => {
    if (dragRef.current?.moved) {
      // Suppress the click that follows the mouseup so a pan never queues an
      // action. The click dispatches before this timeout clears the flag.
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
    }
    dragRef.current = null;
    setIsPanning(false);
  };

  // Pinch-to-zoom on the map (two fingers). Single-finger panning stays native.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let pinch: { startDist: number; startZoom: number } | null = null;
    const touchDist = (t: TouchList) =>
      Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const onTouchStart = (e: TouchEvent) => {
      pinch = e.touches.length === 2 ? { startDist: touchDist(e.touches), startZoom: zoomRef.current } : null;
    };
    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 2 && pinch) {
        e.preventDefault();
        const scale = touchDist(e.touches) / pinch.startDist;
        const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        setZoomAnchored(pinch.startZoom * scale, midX, midY, false);
      }
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) pinch = null;
    };
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onTouchEnd, { passive: true });
    return () => {
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
    };
  }, []);

  // Detonation GIFs: mines and nukes play their explosion asset on top of the
  // particle effects whenever their engine event becomes active.
  useEffect(() => {
    if (!activeFx) return;
    let kind: 'mine' | 'nuke' | null = null;
    let x = 0;
    let y = 0;
    if (
      activeFx.type === 'mine_triggered' &&
      activeFx.fromX !== undefined &&
      activeFx.fromY !== undefined
    ) {
      kind = 'mine';
      x = activeFx.fromX;
      y = activeFx.fromY;
    } else if (
      activeFx.type === 'nuke_launch' &&
      activeFx.toX !== undefined &&
      activeFx.toY !== undefined
    ) {
      kind = 'nuke';
      x = activeFx.toX;
      y = activeFx.toY;
    }
    if (!kind) return;

    const id = ++explosionIdRef.current;
    setExplosions((prev) => [...prev, { id, kind: kind!, x, y }]);
    const timer = window.setTimeout(() => {
      setExplosions((prev) => prev.filter((e) => e.id !== id));
    }, EXPLOSION_DURATION_MS);
    explosionTimersRef.current.push(timer);
  }, [activeFx]);

  useEffect(() => {
    return () => {
      explosionTimersRef.current.forEach((t) => window.clearTimeout(t));
      explosionTimersRef.current = [];
    };
  }, []);

  // Check if tile is in current player's actual 21-tile circular range
  const isTileInCurrentRange = (x: number, y: number) => {
    if (!isRangeAction || !showMyRange || !actualPlayerPos || !currentPlayer?.isAlive) return false;
    return isSquareInPlayerRange(actualPlayerPos.x, actualPlayerPos.y, x, y, GRID_SIZE);
  };

  // Only attacks may use the projected 21-tile circular range. Builds and
  // transfers must resolve from the player's current position.
  const isTileInGhostRange = (x: number, y: number) => {
    if (!hasActiveAction || !isGhostRangeAction || !ghostPosition || !currentPlayer?.isAlive) {
      return false;
    }
    return isSquareInPlayerRange(ghostPosition.x, ghostPosition.y, x, y, GRID_SIZE);
  };

  // Check if tile is a cardinal neighbor of the effective position (move candidates)
  const isMoveCandidate = (x: number, y: number) => {
    if (!hasActiveAction || !isMoveAction || !effectivePlayerPos || !currentPlayer?.isAlive) {
      return false;
    }
    const isCardinalNeighbor =
      (Math.abs(x - effectivePlayerPos.x) === 1 && y === effectivePlayerPos.y) ||
      (Math.abs(y - effectivePlayerPos.y) === 1 && x === effectivePlayerPos.x);
    if (!isCardinalNeighbor) return false;

    const occupiedByPlayer = !!playersByCoord[`${x},${y}`];
    const blockingBuilding = (buildingsByCoord[`${x},${y}`] || []).some(
      (b) => GAME_RULES.BUILDINGS[b.type].blocksMovement
    );
    return !occupiedByPlayer && !blockingBuilding;
  };

  // Check if tile is in the inspected player's circular range (tap or roster)
  const isTileInHoveredRange = (x: number, y: number) => {
    if (!hoveredPlayer || !hoveredPlayer.isAlive) {
      return false;
    }
    return isSquareInPlayerRange(hoveredPlayer.x, hoveredPlayer.y, x, y, GRID_SIZE);
  };

  const animatePlayerTokens = playersOverride !== null;
  const animatedPlayers = playerRecord
    ? Object.values(playerRecord).filter((p) => p.isAlive)
    : [];

  const renderPlayerToken = (tokenPlayer: GridPlayer) => {
    const isZoomed = !isPlayback && zoomedPlayerId === tokenPlayer.id;
    const clearZoom = () =>
      setZoomedPlayerId((cur) => (cur === tokenPlayer.id ? null : cur));

    return (
      <div
        onPointerEnter={(e) => {
          if (!isPlayback && e.pointerType === 'mouse') {
            setZoomedPlayerId(tokenPlayer.id);
          }
        }}
        onPointerLeave={(e) => {
          if (e.pointerType === 'mouse') clearZoom();
        }}
        onPointerDown={(e) => {
          if (!isPlayback && e.pointerType !== 'mouse') {
            setZoomedPlayerId(tokenPlayer.id);
          }
        }}
        onPointerUp={clearZoom}
        onPointerCancel={clearZoom}
        onContextMenu={(e) => e.preventDefault()}
        className={`relative flex flex-col items-center group origin-center transition-transform duration-150 ease-out ${
          isZoomed ? 'z-40 scale-[1.6]' : 'z-20'
        }`}
      >
        {/* 1:1 Rounded Square Avatar */}
        <div
          className={`w-7 h-7 rounded-lg overflow-hidden border bg-zinc-800 relative ${
            tokenPlayer.id === currentPlayer?.id
              ? 'border-2 border-amber-400'
              : 'border-zinc-600'
          }`}
        >
          <img
            src={tokenPlayer.avatarUrl}
            alt={tokenPlayer.username}
            className="w-full h-full object-cover"
            draggable={false}
          />
        </div>

        {/* Health dots indicator */}
        <div className="absolute -top-2 flex gap-0.5 bg-zinc-950/90 px-1 py-0.2 rounded-full border border-zinc-800">
          {Array.from({ length: maxHealth }).map((_, hIdx) => (
            <span
              key={hIdx}
              className={`w-1.5 h-1.5 rounded-full ${
                hIdx < tokenPlayer.health ? 'bg-red-500' : 'bg-zinc-700'
              }`}
            />
          ))}
        </div>

        {/* Username tooltip underneath */}
        <div
          className={`absolute top-7 pointer-events-none whitespace-nowrap bg-zinc-900/90 text-zinc-200 text-[9px] font-medium px-1.5 py-0.5 rounded shadow border border-zinc-700 z-30 transition-opacity ${
            isZoomed ? 'opacity-100' : 'opacity-90 group-hover:opacity-100'
          }`}
        >
          {tokenPlayer.username}
        </div>
      </div>
    );
  };

  const getCellCenterPx = (x: number, y: number) => {
    return {
      cx: (x - 1) * CELL_SIZE + CELL_SIZE / 2,
      cy: (y - 1) * CELL_SIZE + CELL_SIZE / 2,
    };
  };

  return (
    <div className="relative w-full h-full flex flex-col items-center justify-center select-none overflow-hidden">
      {/* Desktop: Grid Map Controls Toolbar (mobile uses the side zoom cluster) */}
      <div className="hidden md:flex absolute top-16 left-6 z-20 items-center gap-2 bg-zinc-950/80 backdrop-blur border border-zinc-800 rounded-xl px-3 py-1.5 shadow-lg text-xs">
        <Crosshair className="w-4 h-4 text-amber-400" />
        <span className="font-bold text-zinc-200">
          {GRID_SIZE}×{GRID_SIZE} {t('SECTOR GRID')}
        </span>
        {hoverCoord && (
          <span className="font-mono text-amber-300 bg-zinc-900 px-2 py-0.5 rounded border border-zinc-700 text-[11px]">
            ({hoverCoord.x}, {hoverCoord.y})
          </span>
        )}
        {selectedTile && (
          <span className="font-mono text-emerald-400 bg-emerald-950/70 px-2 py-0.5 rounded border border-emerald-800 text-[11px]">
            {t('Target: ({x}, {y})', { x: selectedTile.x, y: selectedTile.y })}
          </span>
        )}
        {isNukeLocked && (
          <span className="font-mono text-red-300 bg-red-950/70 px-2 py-0.5 rounded border border-red-800 text-[10px]">
            {t('NUKES LOCKED UNTIL DAY {day}', { day: nukeUnlockDay })}
          </span>
        )}
        {ghostPosition && (
          <span className="font-mono text-cyan-400 bg-cyan-950/70 px-2 py-0.5 rounded border border-cyan-800 text-[11px] flex items-center gap-1">
            <Footprints className="w-3 h-3" />
            {t('Ghost: ({x}, {y})', { x: ghostPosition.x, y: ghostPosition.y })}
          </span>
        )}

        {isRangeAction && (
          <div className="flex items-center gap-2 border-l border-zinc-800 pl-2 ml-1 text-[9px] font-semibold text-zinc-300">
            <span className="flex items-center gap-1">
              <span className="w-2 h-2 rounded-sm bg-sky-500/70 ring-1 ring-sky-300/60" />
              {t('Current')}
            </span>
            {ghostPosition && isGhostRangeAction && (
              <span className="flex items-center gap-1">
                <span className="w-2 h-2 rounded-sm bg-fuchsia-500/70 ring-1 ring-fuchsia-300/60" />
                {t('Projected')}
              </span>
            )}
          </div>
        )}

        <div className="flex items-center gap-1 border-l border-zinc-800 pl-2 ml-1">
          <button
            onClick={() => setZoomAnchored(zoom - 0.1)}
            className="p-1 rounded bg-zinc-900 hover:bg-zinc-800 text-zinc-300"
            title={t('Zoom Out')}
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <span className="font-mono text-[10px] text-zinc-400 w-8 text-center">
            {Math.round(zoom * 100)}%
          </span>
          <button
            onClick={() => setZoomAnchored(zoom + 0.1)}
            className="p-1 rounded bg-zinc-900 hover:bg-zinc-800 text-zinc-300"
            title={t('Zoom In')}
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => setZoomAnchored(1)}
            className="p-1 rounded bg-zinc-900 hover:bg-zinc-800 text-zinc-300"
            title={t('Reset Zoom')}
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>
          {hasOwnMines && (
            <button
              onClick={() => setShowOwnMines((cur) => !cur)}
              className={`p-1 rounded border ${
                showOwnMines
                  ? 'bg-zinc-900 border-zinc-700 text-amber-300'
                  : 'bg-zinc-950 border-zinc-800 text-zinc-500'
              }`}
              title={showOwnMines ? t('Hide my mines (screenshot mode)') : t('Show my mines')}
              aria-pressed={!showOwnMines}
            >
              {showOwnMines ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
            </button>
          )}
        </div>
      </div>

      {/* Mobile: floating zoom cluster (pinch gestures also work) */}
      <div className="md:hidden absolute right-2 top-1/2 -translate-y-1/2 z-20 flex flex-col gap-1 bg-zinc-950/90 backdrop-blur border border-zinc-800 rounded-xl p-1 shadow-lg">
        <button
          onClick={() => setZoomAnchored(zoom + 0.1)}
          className="p-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-300"
          title={t('Zoom In')}
        >
          <ZoomIn className="w-4 h-4" />
        </button>
        <button
          onClick={() => setZoomAnchored(1)}
          className="p-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-300"
          title={t('Reset Zoom')}
        >
          <Maximize2 className="w-4 h-4" />
        </button>
        <button
          onClick={() => setZoomAnchored(zoom - 0.1)}
          className="p-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-300"
          title={t('Zoom Out')}
        >
          <ZoomOut className="w-4 h-4" />
        </button>
        {hasOwnMines && (
          <button
            onClick={() => setShowOwnMines((cur) => !cur)}
            className={`p-2 rounded-lg border ${
              showOwnMines
                ? 'bg-zinc-900 border-zinc-700 text-amber-300'
                : 'bg-zinc-950 border-zinc-800 text-zinc-500'
            }`}
            title={showOwnMines ? t('Hide my mines (screenshot mode)') : t('Show my mines')}
            aria-pressed={!showOwnMines}
          >
            {showOwnMines ? <Eye className="w-4 h-4" /> : <EyeOff className="w-4 h-4" />}
          </button>
        )}
      </div>

      {/* Grid Canvas Scrollport: freely scrollable in every direction.
          Generous margins keep the grid pannable past every edge.
          Desktop pans by dragging and zooms with the mouse wheel. */}
      <div
        ref={containerRef}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={endDrag}
        onMouseLeave={endDrag}
        className="w-full h-full flex overflow-auto overscroll-contain no-scrollbar p-3 md:p-6"
        style={{
          touchAction: 'pan-x pan-y',
          cursor: isPlayback
            ? 'default'
            : hasActiveAction
            ? undefined
            : isPanning
            ? 'grabbing'
            : 'grab',
          paddingTop: topInset > 0 ? topInset + 16 : undefined,
        }}
      >
        <div
          ref={wrapperRef}
          className="shrink-0 relative"
          style={{
            width: CONTENT_W * zoom,
            height: CONTENT_H * zoom,
            margin: PAN_MARGIN,
          }}
        >
          <div
            className="absolute top-0 left-0"
            style={{
              width: CONTENT_W,
              height: CONTENT_H,
              transform: `scale(${zoom})`,
              transformOrigin: 'top left',
              transition: smoothZoom ? 'transform 0.15s ease-out' : 'none',
            }}
          >
            {/* Top Column Coordinate Labels (1..25) */}
            <div className="flex ml-7 mb-1 h-3.5">
              {Array.from({ length: GRID_SIZE }, (_, i) => (
                <div
                  key={`col-${i + 1}`}
                  style={{ width: CELL_SIZE }}
                  className="text-center font-mono text-[9px] text-zinc-500 font-bold"
                >
                  {i + 1}
                </div>
              ))}
            </div>

          <div className="flex">
            {/* Left Row Coordinate Labels (1..25) */}
            <div className="flex flex-col mr-1">
              {Array.from({ length: GRID_SIZE }, (_, j) => (
                <div
                  key={`row-${j + 1}`}
                  style={{ height: CELL_SIZE, width: 24 }}
                  className="flex items-center justify-end pr-1 font-mono text-[9px] text-zinc-500 font-bold"
                >
                  {j + 1}
                </div>
              ))}
            </div>

            {/* 25x25 Board Tiles */}
            <div
              className={`relative grid border border-zinc-800/80 bg-zinc-950/90 shadow-xl ${
                isPlayback ? 'pointer-events-none' : ''
              }`}
              style={{
                gridTemplateColumns: `repeat(${GRID_SIZE}, ${CELL_SIZE}px)`,
                gridTemplateRows: `repeat(${GRID_SIZE}, ${CELL_SIZE}px)`,
                width: GRID_SIZE * CELL_SIZE,
                height: GRID_SIZE * CELL_SIZE,
              }}
            >
              {Array.from({ length: GRID_SIZE * GRID_SIZE }, (_, idx) => {
                const x = (idx % GRID_SIZE) + 1; // 1 to 25
                const y = Math.floor(idx / GRID_SIZE) + 1; // 1 to 25
                const coordKey = `${x},${y}`;
                const playerOnTile = playersByCoord[coordKey];
                const buildingsOnTile = buildingsByCoord[coordKey] || [];
                const plannedOnTile = plannedByCoord[coordKey] || [];
                const plannedAttack = plannedOnTile.find((a) => a.actionType === 'attack');
                const plannedClaim = plannedOnTile.find((a) => a.actionType === 'claim_bank');
                const plannedBuild = plannedOnTile.find(
                  (a) => a.actionType === 'build' && a.buildingType
                );

                const inCurrentRange = isTileInCurrentRange(x, y);
                const inGhostRange = isTileInGhostRange(x, y);
                const moveCandidate = isMoveCandidate(x, y);
                const inHoveredRange = isTileInHoveredRange(x, y);

                const isGhostTile =
                  hasActiveAction &&
                  !!ghostPosition &&
                  ghostPosition.x === x &&
                  ghostPosition.y === y;
                const isFlashTile = flashTile?.x === x && flashTile?.y === y;
                const isNukeBlockedTile =
                  isNukeAction && isTileNukeBlocked(sourceBuildings, x, y);

                const isSelectable = !hasActiveAction
                  ? false
                  : isMoveAction
                  ? moveCandidate
                  : isNukeAction
                  ? !isNukeLocked && !isNukeBlockedTile
                  : isOutOfRangeAttack
                  ? true
                  : inCurrentRange || inGhostRange;

                let tileTone = 'hover:bg-zinc-800/40';
                if (inCurrentRange && inGhostRange) {
                  tileTone = isRangeAction
                    ? 'bg-violet-500/20 ring-1 ring-violet-400/50 hover:bg-violet-500/30'
                    : 'bg-cyan-500/10 ring-1 ring-cyan-500/25';
                } else if (inGhostRange) {
                  tileTone = isRangeAction
                    ? 'bg-fuchsia-500/15 ring-1 ring-fuchsia-400/45 hover:bg-fuchsia-500/25'
                    : 'bg-fuchsia-500/10 ring-1 ring-fuchsia-500/25';
                } else if (inCurrentRange) {
                  tileTone = isRangeAction
                    ? 'bg-sky-500/15 ring-1 ring-sky-400/45 hover:bg-sky-500/25'
                    : 'bg-cyan-500/10 ring-1 ring-cyan-500/25';
                } else if (moveCandidate) {
                  tileTone = 'bg-emerald-500/15 ring-1 ring-emerald-400/45 hover:bg-emerald-500/25';
                } else if (isNukeBlockedTile) {
                  tileTone = 'bg-amber-500/15 ring-1 ring-amber-400/50 hover:bg-amber-500/25';
                } else if (inHoveredRange) {
                  tileTone = 'bg-red-500/15 ring-1 ring-red-500/30';
                }

                return (
                  <div
                    key={coordKey}
                    onClick={() => {
                      // Ignore clicks that belong to a finished drag-pan.
                      if (suppressClickRef.current) return;
                      const readyOwnSilo = buildingsOnTile.find(
                        (b) =>
                          b.type === 'silo' &&
                          b.ownerId === currentPlayer?.id &&
                          b.isArmed &&
                          !b.isSpent
                      );
                      // Clicking one of your ready silos selects it for nuclear
                      // targeting. This also works from the Attack tab so the
                      // hint in the action planner is directly actionable.
                      const canSelectSilo =
                        !hasActiveAction || selectedActionType === 'attack';
                      if (canSelectSilo && readyOwnSilo && onSelectSilo) {
                        setHoverCoord({ x, y });
                        onSelectSilo(readyOwnSilo);
                        return;
                      }
                      if (hasActiveAction && isSelectable) {
                        onTileClick(x, y);
                      } else if (!hasActiveAction) {
                        // Inspection mode (tap a player to highlight their range)
                        setHoverCoord({ x, y });
                        if (playerOnTile) {
                          setHoveredPlayerId((cur) =>
                            cur === playerOnTile.id ? null : playerOnTile.id
                          );
                        } else {
                          setHoveredPlayerId(null);
                        }
                      }
                    }}
                    onMouseEnter={() => {
                      if (isPlayback) return;
                      setHoverCoord({ x, y });
                      if (playerOnTile) setHoveredPlayerId(playerOnTile.id);
                    }}
                    onMouseLeave={() => {
                      if (isPlayback) return;
                      if (playerOnTile && hoveredPlayerId === playerOnTile.id) {
                        setHoveredPlayerId(null);
                      }
                    }}
                    style={{ width: CELL_SIZE, height: CELL_SIZE }}
                    className={`relative border border-zinc-800/35 transition-all flex items-center justify-center touch-manipulation ${
                      hasActiveAction
                        ? isSelectable
                          ? 'cursor-crosshair'
                          : 'cursor-not-allowed'
                        : '' /* inherit the map pan cursor */
                    } ${tileTone}`}
                  >
                    {/* Buildings Layer (SVG icons from public/assets/buildings) */}
                    {buildingsOnTile.map((b) => (
                      <div
                        key={b.id}
                        className={`absolute inset-0 flex items-center justify-center ${
                          b.animationPhase === 'fade-in'
                            ? 'building-fade-in'
                            : b.animationPhase === 'fade-out'
                              ? 'building-fade-out'
                              : ''
                        }`}
                        title={
                          b.type === 'bank'
                            ? t('BANK (HP: {hp}) — Value: {value} (claim next round: {claim})', {
                                hp: b.health,
                                value: b.value ?? 1,
                                claim: getBankClaimValue(b.value ?? 1),
                              })
                            : b.type === 'silo' && !b.isArmed
                              ? t('SILO SCAFFOLD STAGE {stage} — arms in {days} more day(s)', {
                                  stage: b.stage ?? 1,
                                  days: 3 - (b.stage ?? 1),
                                })
                              : t('{type} (HP: {hp})', {
                                  type: upper(t(b.type)),
                                  hp: b.health,
                                })
                        }
                      >
                        {b.type === 'mine' && (
                          <img
                            src={BUILDING_ICON_SRC.mine}
                            alt="mine"
                            draggable={false}
                            className="w-5 h-5 select-none"
                          />
                        )}
                        {b.type === 'outpost' && (
                          <div className="p-0.5 rounded bg-zinc-900/95 border border-zinc-600">
                            <img
                              src={BUILDING_ICON_SRC.outpost}
                              alt="outpost"
                              draggable={false}
                              className="w-4 h-4 select-none"
                            />
                          </div>
                        )}
                        {b.type === 'silo' && (
                          <div
                            title={
                              b.ownerId === currentPlayer?.id && b.isArmed && !b.isSpent
                                ? t('READY SILO - click to target a nuke')
                                : !b.isArmed
                                  ? t('SILO SCAFFOLD STAGE {stage}', { stage: b.stage ?? 1 })
                                  : t('SILO (HP: {hp})', { hp: b.health })
                            }
                            className={`p-0.5 rounded border ${
                              b.isArmed
                                ? 'bg-red-950/90 border-red-500/70'
                                : 'bg-amber-950/70 border-amber-700/60'
                            } ${
                              b.id === selectedNukeSiloId
                                ? 'ring-2 ring-amber-400 animate-pulse'
                                : b.ownerId === currentPlayer?.id && b.isArmed && !b.isSpent
                                  ? 'ring-1 ring-red-400/80'
                                  : ''
                            }`}
                          >
                            <img
                              src={
                                b.isArmed
                                  ? BUILDING_ICON_SRC.silo
                                  : SILO_STAGE_ICON_SRC[b.stage ?? 1]
                              }
                              alt="silo"
                              draggable={false}
                              className="w-4 h-4 select-none"
                            />
                          </div>
                        )}
                        {b.type === 'bank' && (
                          <div className="relative group/bank p-0.5 rounded bg-zinc-900/95 border border-zinc-600">
                            <img
                              src={BUILDING_ICON_SRC.bank}
                              alt="bank"
                              draggable={false}
                              className="w-4 h-4 select-none"
                            />
                            <span className="absolute -bottom-1 -right-1 text-[8px] font-mono font-bold bg-amber-500 text-zinc-950 rounded px-0.5 leading-none">
                              {b.value ?? 1}
                            </span>
                            <div className="pointer-events-none absolute left-1/2 bottom-full z-50 mb-1 hidden -translate-x-1/2 whitespace-nowrap rounded-md border border-amber-700 bg-zinc-950/95 px-2 py-1 text-[9px] font-normal text-amber-200 shadow-xl group-hover/bank:block">
                              <div className="font-bold text-amber-300">{t('BANK')}</div>
                              <div>
                                {t('Value now:')}{' '}
                                <span className="font-mono font-bold">{b.value ?? 1}</span>
                              </div>
                              <div>
                                {t('Claim next round:')}{' '}
                                <span className="font-mono font-bold text-emerald-300">
                                  {getBankClaimValue(b.value ?? 1)}
                                </span>
                              </div>
                              {b.ownerId === currentPlayer?.id && (
                                <div className="font-semibold text-cyan-300">
                                  {t('Click with Build to claim')}
                                </div>
                              )}
                            </div>
                          </div>
                        )}
                        {b.type === 'signal_blocker' && (
                          <div
                            className="p-0.5 rounded bg-cyan-950/80 border border-cyan-600/70"
                            title={t('SIGNAL JAMMER — blocks nuclear targeting in a 3x3 area')}
                          >
                            <img
                              src={BUILDING_ICON_SRC.signal_blocker}
                              alt="signal blocker"
                              draggable={false}
                              className="w-4 h-4 select-none"
                            />
                          </div>
                        )}
                      </div>
                    ))}

                    {/* Planned Action Ghost Markers (queued, unresolved) */}
                    {plannedAttack && (
                      <div
                        className="absolute inset-[2px] rounded-sm border-2 border-red-500/80 bg-red-500/10 pointer-events-none z-10"
                        title={
                          plannedAttack.targetPlayerId
                            ? t('Planned Attack on enemy operative')
                            : t('Planned Attack')
                        }
                      />
                    )}
                    {plannedClaim && (
                      <div
                        className="absolute inset-[2px] rounded-sm border-2 border-dashed border-amber-400/80 pointer-events-none z-10"
                        title={t('Planned Bank Claim')}
                      />
                    )}
                    {plannedBuild && (
                      <div
                        className="absolute inset-0 flex items-center justify-center pointer-events-none z-10"
                        title={t('Planned {type}', { type: t(plannedBuild.buildingType!) })}
                      >
                        <img
                          src={BUILDING_ICON_SRC[plannedBuild.buildingType!]}
                          alt={`planned ${plannedBuild.buildingType}`}
                          draggable={false}
                          className="w-3.5 h-3.5 opacity-60 select-none"
                        />
                      </div>
                    )}

                    {/* Actual Player Token Layer */}
                    {playerOnTile && !animatePlayerTokens && renderPlayerToken(playerOnTile)}

                    {/* Ghost Operative Token (Projected Future Position) */}
                    {isGhostTile && (
                      <div className="relative z-20 flex flex-col items-center pointer-events-none">
                        <div className="w-7 h-7 rounded-lg border-2 border-dashed border-cyan-400 bg-cyan-500/20 flex items-center justify-center">
                          <Footprints className="w-4 h-4 text-cyan-300" />
                        </div>
                        <div className="absolute top-7 whitespace-nowrap bg-cyan-950/90 text-cyan-300 text-[8px] font-mono font-bold px-1 rounded border border-cyan-700/80 shadow">
                          {t('PLANNED POS')}
                        </div>
                      </div>
                    )}

                    {/* Brief confirmation flash when a tile is queued / rejected */}
                    {isFlashTile && flashTile && (
                      <div
                        className={`absolute inset-0 z-40 pointer-events-none rounded-md ${
                          flashTile.kind === 'valid'
                            ? 'tile-flash-valid'
                            : 'tile-flash-invalid'
                        }`}
                      />
                    )}
                  </div>
                );
              })}

              {/* Animated Player Tokens (tweened between tiles during replay) */}
              {animatePlayerTokens && (
                <div className="absolute inset-0 pointer-events-none z-20">
                  {animatedPlayers.map((p) => (
                    <div
                      key={p.id}
                      className="absolute left-0 top-0 flex items-center justify-center"
                      style={{
                        width: CELL_SIZE,
                        height: CELL_SIZE,
                        transform: `translate(${(p.x - 1) * CELL_SIZE}px, ${
                          (p.y - 1) * CELL_SIZE
                        }px)`,
                        transition: 'transform 800ms ease-in-out',
                        willChange: 'transform',
                      }}
                    >
                      {renderPlayerToken(p)}
                    </div>
                  ))}
                </div>
              )}

              {/* Detonation GIF Layer (plays over the particle effects) */}
              {explosions.map((e) => {
                const size = (e.kind === 'nuke' ? 3.6 : 2.4) * CELL_SIZE;
                const cx = (e.x - 1) * CELL_SIZE + CELL_SIZE / 2;
                const cy = (e.y - 1) * CELL_SIZE + CELL_SIZE / 2;
                return (
                  <img
                    key={e.id}
                    src={e.kind === 'nuke' ? NUKE_EXPLOSION_GIF : MINE_EXPLOSION_GIF}
                    alt=""
                    draggable={false}
                    className="absolute pointer-events-none z-40 select-none"
                    style={{
                      width: size,
                      height: size,
                      left: cx - size / 2,
                      top: cy - size / 2,
                    }}
                  />
                );
              })}

              {/* Dynamic SVG Visual FX Layer */}
              <svg
                className="absolute inset-0 pointer-events-none z-30"
                style={{
                  width: GRID_SIZE * CELL_SIZE,
                  height: GRID_SIZE * CELL_SIZE,
                }}
              >
                <defs>
                  <marker
                    id="arrow-yellow"
                    viewBox="0 0 10 10"
                    refX="5"
                    refY="5"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 0 L 10 5 L 0 10 z" fill="#f59e0b" />
                  </marker>
                  <marker
                    id="arrow-red"
                    viewBox="0 0 10 10"
                    refX="5"
                    refY="5"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 0 L 10 5 L 0 10 z" fill="#ef4444" />
                  </marker>
                </defs>

                {/* Planned Nuclear Strikes: 13-tile blast preview */}
                {plannedActions
                  .filter((a) => a.actionType === 'launch_nuke')
                  .map((a, i) => {
                    if (a.x === undefined || a.y === undefined) return null;
                    return (
                      <g key={`planned-nuke-${i}`}>
                        {NUKE_BLAST_OFFSETS.map(({ dx, dy, damage }, j) => {
                          const bx = a.x! + dx;
                          const by = a.y! + dy;
                          if (bx < 1 || bx > GRID_SIZE || by < 1 || by > GRID_SIZE) {
                            return null;
                          }
                          const left = (bx - 1) * CELL_SIZE;
                          const top = (by - 1) * CELL_SIZE;
                          const fill =
                            damage >= 3
                              ? 'rgba(239, 68, 68, 0.28)'
                              : damage === 2
                                ? 'rgba(239, 68, 68, 0.18)'
                                : 'rgba(239, 68, 68, 0.1)';
                          return (
                            <rect
                              key={`planned-nuke-${i}-${j}`}
                              x={left}
                              y={top}
                              width={CELL_SIZE}
                              height={CELL_SIZE}
                              fill={fill}
                              stroke="#ef4444"
                              strokeWidth="1"
                              strokeDasharray="3 2"
                              opacity="0.9"
                            />
                          );
                        })}
                      </g>
                    );
                  })}

                {/* Trajectory from Actual Pos to Ghost Pos */}
                {ghostPosition && currentPlayer && (
                  <g>
                    {(() => {
                      const p1 = getCellCenterPx(currentPlayer.x, currentPlayer.y);
                      const p2 = getCellCenterPx(ghostPosition.x, ghostPosition.y);
                      return (
                        <line
                          x1={p1.cx}
                          y1={p1.cy}
                          x2={p2.cx}
                          y2={p2.cy}
                          stroke="#06b6d4"
                          strokeWidth="2"
                          strokeDasharray="4 3"
                          opacity="0.8"
                        />
                      );
                    })()}
                  </g>
                )}

                {/* Active Events FX */}
                {activeFx && (
                  <>
                    {/* Point Transfer: Yellow Arrow */}
                    {activeFx.type === 'send_points' &&
                      activeFx.fromX !== undefined &&
                      activeFx.toX !== undefined && (
                        <g>
                          {(() => {
                            const p1 = getCellCenterPx(activeFx.fromX!, activeFx.fromY!);
                            const p2 = getCellCenterPx(activeFx.toX!, activeFx.toY!);
                            return (
                              <>
                                <line
                                  x1={p1.cx}
                                  y1={p1.cy}
                                  x2={p2.cx}
                                  y2={p2.cy}
                                  stroke="#f59e0b"
                                  strokeWidth="3"
                                  strokeDasharray="6 4"
                                  markerEnd="url(#arrow-yellow)"
                                />
                                <circle
                                  cx={p2.cx}
                                  cy={p2.cy}
                                  r="22"
                                  fill="none"
                                  stroke="#f59e0b"
                                  strokeWidth="2.5"
                                />
                              </>
                            );
                          })()}
                        </g>
                      )}

                    {/* Attack: Red Arrow & Impact Reticle */}
                    {activeFx.type === 'attack' &&
                      activeFx.fromX !== undefined &&
                      activeFx.toX !== undefined && (
                        <g>
                          {(() => {
                            const p1 = getCellCenterPx(activeFx.fromX!, activeFx.fromY!);
                            const p2 = getCellCenterPx(activeFx.toX!, activeFx.toY!);
                            return (
                              <>
                                <line
                                  x1={p1.cx}
                                  y1={p1.cy}
                                  x2={p2.cx}
                                  y2={p2.cy}
                                  stroke="#ef4444"
                                  strokeWidth="3"
                                  markerEnd="url(#arrow-red)"
                                />
                                <circle
                                  cx={p2.cx}
                                  cy={p2.cy}
                                  r="18"
                                  fill="rgba(239, 68, 68, 0.3)"
                                  stroke="#ef4444"
                                  strokeWidth="2"
                                />
                              </>
                            );
                          })()}
                        </g>
                      )}

                    {/* Mine Detonation FX (GIF + particles do the visual work) */}
                    {activeFx.type === 'mine_triggered' && activeFx.fromX !== undefined && (
                      <g>
                        {(() => {
                          const p = getCellCenterPx(activeFx.fromX!, activeFx.fromY!);
                          return (
                            <text
                              x={p.cx}
                              y={p.cy - 16}
                              fill="#ef4444"
                              fontSize="12"
                              fontWeight="black"
                              textAnchor="middle"
                            >
                              {t('EXPLOSION! -1 HP')}
                            </text>
                          );
                        })()}
                      </g>
                    )}

                    {/* Nuclear Launch 13-tile Impact Area */}
                    {activeFx.type === 'nuke_launch' && activeFx.toX !== undefined && (
                      <g>
                        {(() => {
                          const targetX = activeFx.toX!;
                          const targetY = activeFx.toY!;
                          return (
                            <>
                              {NUKE_BLAST_OFFSETS.map(({ dx, dy, damage }, i) => {
                                const bx = targetX + dx;
                                const by = targetY + dy;
                                if (bx < 1 || bx > GRID_SIZE || by < 1 || by > GRID_SIZE) {
                                  return null;
                                }
                                const fill =
                                  damage >= 3
                                    ? 'rgba(239, 68, 68, 0.6)'
                                    : damage === 2
                                      ? 'rgba(239, 68, 68, 0.35)'
                                      : 'rgba(239, 68, 68, 0.18)';
                                return (
                                  <rect
                                    key={`nuke-impact-${i}`}
                                    x={(bx - 1) * CELL_SIZE}
                                    y={(by - 1) * CELL_SIZE}
                                    width={CELL_SIZE}
                                    height={CELL_SIZE}
                                    fill={fill}
                                    stroke="#ef4444"
                                    strokeWidth="1.5"
                                  />
                                );
                              })}
                              <text
                                x={(targetX - 1) * CELL_SIZE + CELL_SIZE / 2}
                                y={(targetY - 1) * CELL_SIZE + CELL_SIZE / 2}
                                fill="#fff"
                                fontSize="14"
                                fontWeight="black"
                                textAnchor="middle"
                                alignmentBaseline="central"
                              >
                                {t('NUCLEAR BLAST')}
                              </text>
                            </>
                          );
                        })()}
                      </g>
                    )}
                  </>
                )}
              </svg>

              <ParticleLayer activeFx={activeFx} mapSize={GRID_SIZE} cellSize={CELL_SIZE} />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});
