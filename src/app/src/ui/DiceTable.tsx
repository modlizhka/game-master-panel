import { useState } from 'react';
import type { CSSProperties } from 'react';
import { isScoringFace } from '@gm/engine/src/core/state';
import type { DieId, DieInstance, Face, MapNode, RunState } from '@gm/engine/src/core/state';
import type { Action } from '@gm/engine/src/core/action';
import { burnoutPending, legalActions, rollPolicy, suggestions } from '@gm/engine/src/core/policy';
import { scoreRoll } from '@gm/engine/src/scoring/score-roll';
import { desertVisibility } from '@gm/engine/src/scoring/visibility';
import type { DiceMode } from '../store/game-store';
import {
  BASE_LOCK_LIMIT,
  D6_FACES,
  DICE_COUNT,
  DIE_TYPE_LABELS,
  ENCHANT_LABELS,
  ENCHANT_LIST,
  LOCATION_NAMES,
  MONSTER_NAMES,
  VARIANT_NAMES,
  formatBreakdownEntry,
  formatHeroName,
} from './catalog';

const ZERO = DICE_COUNT - DICE_COUNT;
const ONE = BASE_LOCK_LIMIT;

const PIP_SLOTS = ['tl', 'tc', 'tr', 'ml', 'mc', 'mr', 'bl', 'bc', 'br'] as const;
const MAX_D6_FACE = D6_FACES[D6_FACES.length - ONE];

interface DiceTableProps {
  readonly run: RunState;
  readonly currentNode: MapNode | null;
  readonly diceMode: DiceMode;
  readonly onSetDiceMode: (mode: DiceMode) => void;
  readonly onDispatch: (action: Action) => void;
}

export function PhysicalDie({
  face,
  scoring = false,
  rerollTarget = false,
  hidden = false,
  rolling = false,
  dieType = 'normal',
  flooded = false,
  small = false,
}: {
  readonly face: Face;
  readonly scoring?: boolean;
  readonly rerollTarget?: boolean;
  readonly hidden?: boolean;
  readonly rolling?: boolean;
  readonly dieType?: DieInstance['type'];
  readonly flooded?: boolean;
  readonly small?: boolean;
}) {
  const isStandardPip = !hidden && face >= D6_FACES[ZERO] && face <= MAX_D6_FACE;
  const classes = [
    'die-cube',
    small ? 'die-cube--sm' : '',
    hidden ? 'die-cube--hidden' : '',
    scoring ? 'die-cube--scoring' : '',
    rerollTarget ? 'die-cube--reroll' : '',
    rolling ? 'die-cube--rolling' : '',
    dieType !== 'normal' ? `die-cube--${dieType}` : '',
    flooded ? 'die-cube--flooded' : '',
  ]
    .filter(Boolean)
    .join(' ');

  if (hidden) {
    return (
      <div className={classes} aria-label="Грань скрыта Пустыней">
        ?
      </div>
    );
  }

  return (
    <div
      className={classes}
      data-face={isStandardPip ? String(face) : 'custom'}
      aria-label={`Грань ${face}${scoring ? ', зачётная' : ''}`}
    >
      {isStandardPip ? (
        PIP_SLOTS.map((slot) => <span key={slot} className={`pip pip-${slot}`} aria-hidden="true" />)
      ) : (
        <span className="die-face-text tabular">{face}</span>
      )}
    </div>
  );
}

function clampRatio(current: number, max: number): number {
  if (max <= ZERO) return ZERO;
  if (current <= ZERO) return ZERO;
  if (current >= max) return ONE;
  return current / max;
}

export function DiceTable({
  run,
  currentNode,
  diceMode,
  onSetDiceMode,
  onDispatch,
}: DiceTableProps) {
  const [rollAnimKey, setRollAnimKey] = useState(ZERO);
  const [manualFaces, setManualFaces] = useState<Record<DieId, Face>>({});
  const [enchantDieId, setEnchantDieId] = useState<DieId>('');

  const policy = rollPolicy(run);
  const legal = legalActions(run);
  const engineSuggestions = suggestions(run);
  const visibility = desertVisibility(run);
  const isBurnoutPending = run.phase === 'accepted' && burnoutPending(run);
  const rerollSet = new Set<DieId>(run.phase === 'choice' ? policy.requiredDice : []);

  const activeHero = run.party.find((c) => c.id === run.active) ?? null;
  const activeHeroName = run.active ? formatHeroName(run.active, run.party) : '—';

  const nodeEnemy =
    currentNode && (currentNode.kind === 'battle' || currentNode.kind === 'boss')
      ? currentNode.content.enemy
      : null;

  const enemyMonster = run.battle ? run.battle.enemy.monster : nodeEnemy?.monster ?? null;
  const enemyVariant = run.battle ? run.battle.enemy.variant : nodeEnemy?.variant ?? null;
  const enemyHp = run.battle ? run.battle.enemy.hp : nodeEnemy?.maxHp ?? null;
  const enemyMaxHp = run.battle ? run.battle.enemy.maxHp : nodeEnemy?.maxHp ?? null;
  const enemyDice = run.battle ? run.battle.enemy.diceCount : nodeEnemy?.diceCount ?? null;
  const locationId = run.battle ? run.battle.location : nodeEnemy?.location ?? null;

  const enemyTitle = enemyMonster
    ? [
        enemyVariant ? VARIANT_NAMES[enemyVariant] ?? enemyVariant : '',
        MONSTER_NAMES[enemyMonster],
      ]
        .filter(Boolean)
        .join(' ')
    : currentNode?.kind === 'boss'
      ? 'Босс этажа'
      : 'Стол броска';

  const rollPreview =
    run.phase === 'accepted' && run.table.length > ZERO
      ? scoreRoll(run.table.map((d) => d.face))
      : null;
  const previewBreakdown = run.overrideBreakdown ?? rollPreview?.breakdown ?? [];
  const previewTotal = run.overrideBreakdown
    ? run.overrideBreakdown.reduce((sum, entry) => sum + entry.score, ZERO)
    : rollPreview?.total ?? ZERO;

  const requiredCount = policy.requiredDice.length;
  const allManualEntered =
    requiredCount > ZERO && policy.requiredDice.every((id) => typeof manualFaces[id] === 'number');

  const canLock = legal.includes('LOCK');
  const canClockReroll = engineSuggestions.some((s) => s.action === 'CLOCK_REROLL');
  const clockSuggestion = engineSuggestions.find((s) => s.action === 'CLOCK_REROLL');
  const canMageEnchant =
    run.phase === 'accepted' &&
    activeHero?.class === 'mage' &&
    legal.includes('ENCHANT') &&
    run.table.length > ZERO;

  const selectedEnchantDie =
    run.table.some((d) => d.id === enchantDieId) ? enchantDieId : run.table[ZERO]?.id ?? '';

  const triggerVirtualRoll = () => {
    setRollAnimKey((k) => k + ONE);
    onDispatch({ type: 'ROLL' });
  };

  const triggerReroll = () => {
    setRollAnimKey((k) => k + ONE);
    onDispatch({ type: 'REROLL' });
  };

  const triggerClockReroll = () => {
    setRollAnimKey((k) => k + ONE);
    onDispatch({ type: 'CLOCK_REROLL' });
  };

  const submitManualFaces = () => {
    const faces: Record<DieId, Face> = {};
    for (const id of policy.requiredDice) {
      const picked = manualFaces[id];
      if (typeof picked !== 'number') return;
      faces[id] = picked;
    }
    setManualFaces({});
    onDispatch({ type: 'ENTER_FACES', faces });
  };

  const hpBarStyle = {
    '--hp-ratio': clampRatio(enemyHp ?? ZERO, enemyMaxHp ?? ONE),
  } as CSSProperties;

  return (
    <section aria-label="Игровой стол" className="gm-stage-table">
      <div className="table-frame">
        <div className="table-header">
          <div className="encounter-block">
            <h2 className="encounter-name">{enemyTitle}</h2>
            <div className="encounter-meta">
              {locationId && <span>Локация: {LOCATION_NAMES[locationId]}</span>}
              {enemyDice !== null && (
                <span className="tabular">Атака врага: {enemyDice}д6</span>
              )}
              <span>Ходит: {activeHeroName}</span>
            </div>
          </div>

          {enemyHp !== null && enemyMaxHp !== null && (
            <div className="enemy-hp-box">
              <div className="enemy-hp-row">
                <span className="enemy-hp-label">Здоровье врага</span>
                <span className="enemy-hp-num">
                  {enemyHp} / {enemyMaxHp}
                </span>
              </div>
              <div className="hp-track" aria-hidden="true">
                <div className="hp-fill" style={hpBarStyle} />
              </div>
            </div>
          )}
        </div>

        {!visibility.facesVisible && (
          <div className="desert-strip">
            Пустыня скрывает грани и накопленный банк до записи или сгорания. Зачётность костей видна.
          </div>
        )}

        <div className="felt-arena">
          {run.table.length === ZERO ? (
            <>
              <div className="dice-tray">
                {Array.from({ length: requiredCount > ZERO ? requiredCount : DICE_COUNT }, (_, idx) => (
                  <div key={idx} className="die-slot">
                    <div className="die-cube die-cube--empty" aria-hidden="true">
                      —
                    </div>
                    <span className="die-caption">Кость {idx + ONE}</span>
                  </div>
                ))}
              </div>
              <p className="felt-empty-hint">
                Стол готов к броску. Бросьте кости на сукно или введите выпавшие грани с физического стола.
              </p>
            </>
          ) : (
            <div className="dice-tray" key={`tray-${rollAnimKey}`}>
              {run.table.map((die, idx) => {
                const scoring = isScoringFace(die.face);
                const willReroll = rerollSet.has(die.id);
                return (
                  <div key={die.id} className="die-slot">
                    <PhysicalDie
                      face={die.face}
                      scoring={scoring}
                      rerollTarget={willReroll}
                      hidden={!visibility.facesVisible}
                      rolling={rollAnimKey > ZERO}
                      dieType={die.type}
                      flooded={die.flooded}
                    />
                    <div className="die-caption">
                      <span>Кость {idx + ONE}</span>
                      {scoring && <span className="die-tag die-tag--scoring">зачётная</span>}
                      {willReroll && <span className="die-tag die-tag--reroll">переброс</span>}
                      {die.type !== 'normal' && (
                        <span className="die-tag die-tag--reroll">{DIE_TYPE_LABELS[die.type]}</span>
                      )}
                      {die.enchant && (
                        <span className="die-tag die-tag--enchant">{ENCHANT_LABELS[die.enchant]}</span>
                      )}
                      {die.flooded && <span className="die-tag die-tag--reroll">затоплена</span>}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="bank-strip">
          <div className="bank-numbers">
            <div className="bank-stat">
              <span className="bank-stat-label">Текущий банк</span>
              <span className="bank-stat-value bank-stat-value--accent">
                {visibility.totalVisible ? run.bank.current : 'Скрыто'}
              </span>
            </div>
            <div className="bank-stat">
              <span className="bank-stat-label">Закреплено</span>
              <span className="bank-stat-value">
                {visibility.lockedVisible ? run.bank.locked : 'Скрыто'}
              </span>
            </div>
            {run.phase === 'accepted' && rollPreview && (
              <div className="bank-stat">
                <span className="bank-stat-label">Оценка этого броска</span>
                <span className="bank-stat-value">
                  {visibility.previewVisible ? `+${previewTotal}` : 'Скрыто'}
                </span>
              </div>
            )}
          </div>

          <div className="breakdown-list" aria-label="Разбивка комбинаций">
            {run.phase === 'accepted' ? (
              !visibility.breakdownVisible ? (
                <span className="breakdown-empty">Разбивка скрыта Пустыней</span>
              ) : previewBreakdown.length > ZERO ? (
                previewBreakdown.map((entry, idx) => (
                  <span key={idx} className="breakdown-chip">
                    {formatBreakdownEntry(entry)}
                  </span>
                ))
              ) : (
                <span className="breakdown-empty">Зачётных комбинаций нет</span>
              )
            ) : !visibility.breakdownVisible ? (
              <span className="breakdown-empty">Разбивка скрыта Пустыней</span>
            ) : run.bank.breakdown.length > ZERO ? (
              run.bank.breakdown.map((entry, idx) => (
                <span key={idx} className="breakdown-chip">
                  {formatBreakdownEntry(entry)}
                </span>
              ))
            ) : (
              <span className="breakdown-empty">Банк пуст</span>
            )}
          </div>
        </div>
      </div>

      {isBurnoutPending && (
        <div className="burnout-note" role="status">
          Ни одной зачётной грани — при оценке незакреплённый банк сгорит, а ход завершится.
        </div>
      )}

      {run.phase === 'choice' && policy.obligation !== 'choice' && (
        <div className="obligation-note" role="status">
          {policy.isDouble
            ? policy.recordAllowed
              ? 'Выпал дубль, но Нумератор разрешает записать банк вместо переброса всех костей.'
              : 'Обязательный переброс всех костей: среди незачётных выпал дубль.'
            : policy.obligation === 'reroll-all'
              ? 'Все кости зачётные — обязательный переброс всей руки с сохранением банка.'
              : 'Обязательный переброс незачётных костей: на столе слишком много незачётных граней.'}
        </div>
      )}

      {run.phase === 'roll' && diceMode === 'physical' && requiredCount > ZERO && (
        <div className="manual-dock">
          <div className="manual-dock-head">
            <h3 className="manual-dock-title">Ввод граней с физического стола</h3>
            <span className="field-hint">
              Выберите грань для каждой из {requiredCount} костей
            </span>
          </div>
          <div className="manual-rows">
            {policy.requiredDice.map((id, idx) => (
              <div key={id} className="manual-die-group">
                <span className="manual-die-label">Кость {idx + ONE}</span>
                {D6_FACES.map((face) => (
                  <button
                    key={face}
                    type="button"
                    className={`face-btn${manualFaces[id] === face ? ' face-btn--picked' : ''}`}
                    aria-pressed={manualFaces[id] === face}
                    onClick={() => setManualFaces((prev) => ({ ...prev, [id]: face }))}
                  >
                    {face}
                  </button>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}

      {canMageEnchant && selectedEnchantDie && (
        <div className="enchant-panel">
          <span className="enchant-label">Окно Мага:</span>
          <select
            aria-label="Кость для зачарования"
            className="enchant-select"
            value={selectedEnchantDie}
            onChange={(e) => setEnchantDieId(e.target.value)}
          >
            {run.table.map((d, idx) => (
              <option key={d.id} value={d.id}>
                Кость {idx + ONE} (грань {visibility.facesVisible ? d.face : '?'})

              </option>
            ))}
          </select>
          {ENCHANT_LIST.map((ench) => (
            <button
              key={ench}
              type="button"
              className="btn btn--sm"
              onClick={() => onDispatch({ type: 'ENCHANT', die: selectedEnchantDie, enchant: ench })}
            >
              {ENCHANT_LABELS[ench]}
            </button>
          ))}
        </div>
      )}

      <div className="action-bar">
        <div className="action-group">
          {run.phase === 'roll' && (
            <>
              <button type="button" className="btn btn--primary" onClick={triggerVirtualRoll}>
                Бросить кости
              </button>
              {diceMode === 'physical' && (
                <button
                  type="button"
                  className="btn"
                  disabled={!allManualEntered}
                  onClick={submitManualFaces}
                >
                  Принять грани
                </button>
              )}
            </>
          )}

          {run.phase === 'accepted' && (
            <>
              <button
                type="button"
                className={isBurnoutPending ? 'btn btn--danger' : 'btn btn--primary'}
                onClick={() => onDispatch({ type: 'EVALUATE_ROLL' })}
              >
                Оценить бросок
              </button>
              {canClockReroll && (
                <button
                  type="button"
                  className="btn btn--primary"
                  title={clockSuggestion?.reason}
                  onClick={triggerClockReroll}
                >
                  Перебросить (Часы)
                </button>
              )}
            </>
          )}

          {run.phase === 'choice' && (
            <>
              <button
                type="button"
                className="btn btn--primary"
                disabled={!policy.recordAllowed}
                title={
                  policy.recordAllowed
                    ? 'Записать накопленный банк и завершить ход'
                    : 'Запись недоступна при обязательном перебросе'
                }
                onClick={() => onDispatch({ type: 'RECORD' })}
              >
                Записать
              </button>
              <button type="button" className="btn" onClick={triggerReroll}>
                Перебросить ({policy.requiredDice.length})
              </button>
              <button
                type="button"
                className="btn"
                disabled={!canLock}
                title={canLock ? 'Закрепить текущий банк от сгорания' : 'Закрепление недоступно'}
                onClick={() => onDispatch({ type: 'LOCK' })}
              >
                Закрепить
              </button>
            </>
          )}
        </div>

        {run.phase === 'roll' && (
          <div className="mode-switch" role="group" aria-label="Режим ввода костей">
            <button
              type="button"
              className={`mode-btn${diceMode === 'virtual' ? ' mode-btn--active' : ''}`}
              aria-pressed={diceMode === 'virtual'}
              onClick={() => onSetDiceMode('virtual')}
            >
              Виртуальные кости
            </button>
            <button
              type="button"
              className={`mode-btn${diceMode === 'physical' ? ' mode-btn--active' : ''}`}
              aria-pressed={diceMode === 'physical'}
              onClick={() => onSetDiceMode('physical')}
            >
              Живой стол
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
