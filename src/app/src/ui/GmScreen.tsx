import { StrictMode, useState } from 'react';
import type { CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import { useShallow } from 'zustand/react/shallow';
import type { CharacterId, ClassId, MapNode } from '@gm/engine/src/core/state';
import { useGameStore } from '../store/game-store';
import {
  ALTAR_CATEGORIES,
  ALTAR_GOLD,
  BASE_HP,
  BASE_LOCK_LIMIT,
  CATEGORY_LABELS,
  CLASS_HINTS,
  CLASS_LABELS,
  D6_FACES,
  DEBUFF_LABELS,
  DICE_COUNT,
  EVENT_KIND_LABELS,
  ITEM_CATALOG,
  NODE_KIND_LABELS,
  PARTY_MAX,
  PHASE_LABELS,
  charIds,
  findCurrentNode,
  formatHeroName,
  formatNodeLabel,
} from './catalog';
import { DiceTable, PhysicalDie } from './DiceTable';
import './gm-screen.css';

const ZERO = DICE_COUNT - DICE_COUNT;
const ONE = BASE_LOCK_LIMIT;
const PLAYER_COUNTS = Array.from({ length: PARTY_MAX }, (_, idx) => idx + ONE);
const CLASS_IDS: readonly ClassId[] = ['knight', 'mage'];
const PREVIEW_FACES = D6_FACES.slice(ZERO, DICE_COUNT);

function clampHeroHpRatio(hp: number, calcHp: number): number {
  if (calcHp <= ZERO || hp <= ZERO) return ZERO;
  if (hp >= calcHp) return ONE;
  return hp / calcHp;
}

export function GmScreen() {
  const { run, rejected, lastNotice, logLength, diceMode } = useGameStore(
    useShallow((s) => ({
      run: s.run,
      rejected: s.rejected,
      lastNotice: s.lastNotice,
      logLength: s.actionLog.length,
      diceMode: s.diceMode,
    })),
  );
  const dispatch = useGameStore((s) => s.dispatch);
  const setDiceMode = useGameStore((s) => s.setDiceMode);

  const [players, setPlayers] = useState(ONE);
  const [classes, setClasses] = useState<ClassId[]>(['knight']);
  const [seedInput, setSeedInput] = useState('');
  const [seedError, setSeedError] = useState<string | null>(null);
  const [altarOwner, setAltarOwner] = useState<CharacterId>('');

  const currentNode: MapNode | null = findCurrentNode(run.map.floors, run.node);
  const currentFloorNodes =
    run.floor > ZERO ? run.map.floors[run.floor - ONE] ?? [] : [];
  const currentNodeIdx = currentFloorNodes.findIndex((n) => n.id === run.node);

  const altarOptions =
    currentNode && currentNode.kind === 'altar' ? currentNode.content.altar.options : null;

  const effectiveAltarOwner =
    run.party.some((c) => c.id === altarOwner) ? altarOwner : run.active;

  const allJournalEvents = run.journal.segments.flat().concat(run.journal.tail);
  const recentJournal = allJournalEvents.slice(-14).reverse();

  const handlePlayerCount = (count: number) => {
    setPlayers(count);
    setClasses((prev) =>
      Array.from({ length: count }, (_, idx) => prev[idx] ?? 'knight'),
    );
  };

  const handleStartRun = () => {
    const trimmed = seedInput.trim();
    let parsedSeed: number | undefined;
    if (trimmed !== '') {
      const num = Number(trimmed);
      if (!Number.isInteger(num) || num < ZERO) {
        setSeedError('Введите целое неотрицательное число или оставьте поле пустым');
        return;
      }
      parsedSeed = num;
    }
    setSeedError(null);
    dispatch({
      type: 'INIT_RUN',
      players,
      classes,
      seed: parsedSeed,
      initiative: charIds(players),
    });
  };

  return (
    <div className="gm-shell">
      <header className="gm-topbar">
        <div className="gm-brand">
          <h1 className="gm-title">Ширма ГМа</h1>
          <span className="gm-phase-badge">{PHASE_LABELS[run.phase]}</span>
        </div>

        <ul className="gm-telemetry" aria-label="Сводка забега">
          <li className="gm-metric">
            <span className="gm-metric-label">Этаж</span>
            <span className="gm-metric-value">{run.floor > ZERO ? run.floor : '—'}</span>
          </li>
          <li className="gm-metric">
            <span className="gm-metric-label">Золото</span>
            <span className="gm-metric-value gm-metric-value--gold">{run.gold}</span>
          </li>
          <li className="gm-metric">
            <span className="gm-metric-label">Костей в руке</span>
            <span className="gm-metric-value">{DICE_COUNT}</span>
          </li>
          {run.phase !== 'setup' && (
            <li className="gm-metric">
              <span className="gm-metric-label">Сид</span>
              <span className="gm-metric-value">{run.seed}</span>
            </li>
          )}
        </ul>
      </header>

      {currentFloorNodes.length > ZERO && (
        <nav className="gm-route" aria-label="Маршрут этажа">
          <span className="gm-route-title">Этаж {run.floor}</span>
          <ol className="gm-route-list">
            {currentFloorNodes.map((node, idx) => {
              const statusClass =
                idx < currentNodeIdx
                  ? 'gm-route-node--passed'
                  : idx === currentNodeIdx
                    ? 'gm-route-node--current'
                    : 'gm-route-node--upcoming';
              return (
                <li key={node.id} className="gm-route-item">
                  <span
                    className={`gm-route-node ${statusClass}`}
                    {...(idx === currentNodeIdx ? { 'aria-current': 'step' as const } : {})}
                  >
                    {formatNodeLabel(node)}
                  </span>
                  {idx < currentFloorNodes.length - ONE && (
                    <span className="gm-route-sep" aria-hidden="true" />
                  )}
                </li>
              );
            })}
          </ol>
        </nav>
      )}

      <div className="gm-layout">
        <main className="gm-stage">
          {run.runComplete && (
            <div className="gm-banner gm-banner--victory" role="status">
              <div className="gm-banner-title">Босс последнего этажа повержен</div>
              <div className="gm-banner-hint">Забег завершён победой партии.</div>
            </div>
          )}

          {lastNotice !== null && (
            <div className="gm-banner gm-banner--notice" role="status">
              {lastNotice}
            </div>
          )}

          {rejected !== null && (
            <div className="gm-banner gm-banner--reject" role="alert">
              <div className="gm-banner-title">Отклонено: {rejected.reason}</div>
              <div className="gm-banner-hint">
                Состояние не изменилось — выберите действие, доступное в текущей фазе.
              </div>
            </div>
          )}

          {run.phase === 'setup' && (
            <section className="setup-grid" aria-label="Настройка забега">
              <div className="setup-form">
                <div>
                  <h2 className="section-heading">Соберите партию перед первым этажом</h2>
                  <p className="section-lead">
                    Задайте число героев, их классы и при необходимости сид. После старта партия попадёт к Алтарю.
                  </p>
                </div>

                <div className="field-group">
                  <span className="field-label">Число героев (от {ONE} до {PARTY_MAX})</span>
                  <div className="segmented" role="group" aria-label="Число героев">
                    {PLAYER_COUNTS.map((count) => (
                      <button
                        key={count}
                        type="button"
                        className={`segmented-btn${players === count ? ' segmented-btn--selected' : ''}`}
                        aria-pressed={players === count}
                        onClick={() => handlePlayerCount(count)}
                      >
                        {count}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="field-group">
                  <span className="field-label">Состав партии и классы</span>
                  <div className="roster-list">
                    {classes.map((cls, idx) => {
                      const id = charIds(players)[idx];
                      return (
                        <div key={id} className="roster-row">
                          <div className="roster-hero">
                            <span className="roster-hero-name">{formatHeroName(id)}</span>
                            <span className="roster-hero-hp">
                              {BASE_HP} HP, {CLASS_HINTS[cls]}
                            </span>
                          </div>
                          <div className="segmented" role="group" aria-label={`Класс для ${formatHeroName(id)}`}>
                            {CLASS_IDS.map((classId) => (
                              <button
                                key={classId}
                                type="button"
                                className={`segmented-btn${cls === classId ? ' segmented-btn--selected' : ''}`}
                                aria-pressed={cls === classId}
                                onClick={() =>
                                  setClasses((prev) =>
                                    prev.map((c, pos) => (pos === idx ? classId : c)),
                                  )
                                }
                              >
                                {CLASS_LABELS[classId]}
                              </button>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div className="field-group">
                  <label className="field-label" htmlFor="gm-seed-input">
                    Сид генерации
                  </label>
                  <div className="seed-row">
                    <input
                      id="gm-seed-input"
                      type="text"
                      inputMode="numeric"
                      className="text-input"
                      value={seedInput}
                      onChange={(e) => {
                        setSeedInput(e.target.value);
                        if (seedError) setSeedError(null);
                      }}
                      placeholder="Пусто — случайный"
                    />
                    <span className="field-hint">Одинаковый сид повторяет карту и врагов</span>
                  </div>
                  {seedError && <span className="field-error">{seedError}</span>}
                </div>

                <div>
                  <button type="button" className="btn btn--primary" onClick={handleStartRun}>
                    Начать забег
                  </button>
                </div>
              </div>

              <aside className="setup-table-preview" aria-label="Состав руки">
                <h3 className="setup-preview-title">Рука броска: {DICE_COUNT} костей</h3>
                <div className="setup-preview-dice">
                  {PREVIEW_FACES.map((face) => (
                    <PhysicalDie
                      key={face}
                      face={face}
                      scoring={face === D6_FACES[ZERO] || face === D6_FACES[DICE_COUNT - ONE]}
                      small
                    />
                  ))}
                </div>
                <p className="setup-preview-note">
                  Единицы и пятёрки дают зачётные очки. На столе поддерживаются виртуальные броски и ручной ввод граней с живого стола.
                </p>
              </aside>
            </section>
          )}

          {run.phase === 'altar' && altarOptions !== null && (
            <section className="altar-section" aria-label="Алтарь">
              <div>
                <h2 className="section-heading">Алтарь первого этажа</h2>
                <p className="section-lead">
                  Выберите одно усиление для партии. В общий кошелёк сразу добавится +{ALTAR_GOLD} золота, затем откроется первый бой.
                </p>
              </div>

              {run.party.length > ONE && (
                <div className="altar-owner-bar">
                  <span className="field-label">Получатель предмета:</span>
                  <div className="segmented" role="group" aria-label="Получатель предмета">
                    {run.party.map((hero) => (
                      <button
                        key={hero.id}
                        type="button"
                        className={`segmented-btn${effectiveAltarOwner === hero.id ? ' segmented-btn--selected' : ''}`}
                        aria-pressed={effectiveAltarOwner === hero.id}
                        onClick={() => setAltarOwner(hero.id)}
                      >
                        {formatHeroName(hero.id, run.party)}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="altar-options">
                {altarOptions.map((option, idx) => {
                  const category = ALTAR_CATEGORIES[idx];
                  const item = option ? ITEM_CATALOG[option] : null;
                  return (
                    <article
                      key={category}
                      className={`altar-option${item === null ? ' altar-option--empty' : ''}`}
                    >
                      <div>
                        <div className="altar-cat">{CATEGORY_LABELS[category] ?? category}</div>
                        <h3 className="altar-item-name">
                          {item ? item.name : 'Пул исчерпан'}
                        </h3>
                        <p className="altar-item-desc">
                          {item
                            ? item.description
                            : 'В этой категории не осталось доступных предметов.'}
                        </p>
                      </div>
                      <button
                        type="button"
                        className="btn btn--primary"
                        disabled={item === null}
                        onClick={() =>
                          dispatch({
                            type: 'NODE_ACTION',
                            payload: {
                              event: 'altar',
                              params: { category, owner: effectiveAltarOwner },
                            },
                          })
                        }
                      >
                        Взять усиление
                      </button>
                    </article>
                  );
                })}
              </div>
            </section>
          )}

          {(run.phase === 'roll' || run.phase === 'accepted' || run.phase === 'choice') && (
            <DiceTable
              run={run}
              currentNode={currentNode}
              diceMode={diceMode}
              onSetDiceMode={setDiceMode}
              onDispatch={dispatch}
            />
          )}

          {run.phase === 'node' && (
            <section className="state-panel" aria-label="Небоевой узел">
              <h2 className="section-heading">
                {currentNode?.kind === 'event'
                  ? EVENT_KIND_LABELS[currentNode.content.event.event]
                  : currentNode
                    ? NODE_KIND_LABELS[currentNode.kind]
                    : 'Узел маршрута'}
              </h2>
              <p className="section-lead">
                Этот узел ещё не открыт — механика небоевых комнат пока не подключена в движке.
              </p>
            </section>
          )}

          {run.phase === 'lost' && (
            <section className="state-panel state-panel--lost" aria-label="Поражение">
              <h2 className="section-heading">Партия погибла</h2>
              <p className="section-lead">
                Все герои выбыли из строя. Начните новый забег, чтобы сбросить карту и собрать свежую партию.
              </p>
              <div className="state-summary">
                <div className="gm-metric">
                  <span className="gm-metric-label">Этаж</span>
                  <span className="gm-metric-value">{run.floor}</span>
                </div>
                <div className="gm-metric">
                  <span className="gm-metric-label">Золото</span>
                  <span className="gm-metric-value gm-metric-value--gold">{run.gold}</span>
                </div>
                <div className="gm-metric">
                  <span className="gm-metric-label">Хэш цепочки</span>
                  <span className="gm-metric-value">{run.journal.hash.slice(ZERO, 8)}</span>
                </div>
              </div>
              <div>
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => dispatch({ type: 'NEW_RUN' })}

                >
                  Начать новый забег
                </button>
              </div>
            </section>
          )}

          {run.party.length > ZERO && (
            <section className="party-section" aria-label="Партия">
              <h3 className="party-heading">Партия</h3>
              <div className="party-list">
                {run.party.map((hero) => {
                  const isActive = hero.id === run.active && run.phase !== 'lost';
                  const isFallen = hero.hp <= ZERO;
                  const ratio = clampHeroHpRatio(hero.hp, hero.calculatedHp);
                  const lowHp = hero.hp * (ONE + ONE) <= hero.calculatedHp;
                  const barStyle = { '--hp-ratio': ratio } as CSSProperties;
                  return (
                    <article
                      key={hero.id}
                      className={`hero-strip${isActive ? ' hero-strip--active' : ''}${isFallen ? ' hero-strip--fallen' : ''}`}
                    >
                      <div className="hero-top">
                        <div>
                          <span className="hero-name">{formatHeroName(hero.id, run.party)}</span>{' '}
                          <span className="hero-role">{CLASS_LABELS[hero.class]}</span>
                        </div>
                        {isActive && <span className="hero-turn-tag">Активный ход</span>}
                        {isFallen && <span className="hero-role">Выбыл</span>}
                      </div>

                      <div className="hero-hp-row">
                        <span className="hero-role">Здоровье</span>
                        <span>
                          {hero.hp} / {hero.calculatedHp}
                        </span>
                      </div>
                      <div className="hp-track" aria-hidden="true">
                        <div
                          className={`hp-fill ${lowHp ? 'hp-fill--low' : 'hp-fill--hero'}`}
                          style={barStyle}
                        />
                      </div>

                      {(hero.inventory.length > ZERO || hero.debuffs.length > ZERO) && (
                        <div className="hero-items">
                          {hero.inventory.map((itemId, itemIdx) => {
                            const entry = ITEM_CATALOG[itemId];
                            return (
                              <span
                                key={`${itemId}-${itemIdx}`}
                                className="item-tag"
                                title={entry.description}
                              >
                                {entry.name}
                              </span>
                            );
                          })}
                          {hero.debuffs.map((debuff, debuffIdx) => (
                            <span
                              key={`${debuff}-${debuffIdx}`}
                              className="item-tag item-tag--debuff"
                            >
                              {DEBUFF_LABELS[debuff]}
                            </span>
                          ))}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </section>
          )}
        </main>

        <aside className="gm-journal" aria-label="Журнал забега">
          <div className="journal-head">
            <h2 className="journal-title">Журнал забега</h2>
            <div className="journal-meta">
              <span>Хэш {run.journal.hash.slice(ZERO, 8)}</span>
              <span>Действий: {logLength}</span>
            </div>
          </div>

          {recentJournal.length === ZERO ? (
            <p className="journal-empty">
              События появятся здесь после начала забега. Каждое принятое действие фиксируется в цепочке.
            </p>
          ) : (
            <ol className="journal-list">
              {recentJournal.map((event, idx) => (
                <li
                  key={`${allJournalEvents.length - idx}-${event.type}`}
                  className={`journal-entry${idx === ZERO ? ' journal-entry--latest' : ''}`}
                >
                  {event.text}
                </li>
              ))}
            </ol>
          )}
        </aside>
      </div>
    </div>
  );
}

export function mountGmScreen(root: HTMLElement): void {
  createRoot(root).render(
    <StrictMode>
      <GmScreen />
    </StrictMode>,
  );
}
