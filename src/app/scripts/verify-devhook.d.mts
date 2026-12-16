/** Результат build-проверки dev-хука (REP-007 AC-3). */
export interface DevhookBuildCheckResult {
  /** Вхождения "__GAME__" в production dist (ожидается 0). */
  readonly prodHits: number;
  /** Вхождения "__GAME__" в dev dist (контроль; ожидается > 0). */
  readonly devHits: number;
  /** prodHits === 0 && devHits > 0. */
  readonly ok: boolean;
}

/** Собирает production/dev-сборки во временных каталогах и считает литерал. */
export function runDevhookBuildCheck(): DevhookBuildCheckResult;

/** Результат runtime-пробы артефакта в chromium (typeof + состав). */
export interface DevhookRuntimeProbe {
  /** typeof window.__GAME__ после загрузки бандла ("undefined" | "object"). */
  readonly type: string;
  /** Ключи хука (отсортированы); null, если хук не опубликован. */
  readonly keys: readonly string[] | null;
  /** Ключи среза getState() (отсортированы); null, если хука нет. */
  readonly stateKeys: readonly string[] | null;
}

/** Результат runtime-проверки артефактов (AC-3, rework-2). */
export interface DevhookRuntimeCheckResult {
  /** Production-сборка: ожидается type "undefined". */
  readonly prod: DevhookRuntimeProbe;
  /** Dev-сборка: ожидается type "object" + контрактные ключи. */
  readonly dev: DevhookRuntimeProbe;
  /** prod undefined; dev object + ровно три операции + срез данных getState. */
  readonly ok: boolean;
}

/**
 * Runtime-проверка артефактов: chromium (headless) грузит каждую сборку с
 * минимального http-сервера node:http, оценивает typeof window.__GAME__.
 * Сборки во временных каталогах os.tmpdir, полная очистка. Вне Vitest (CI).
 */
export function runDevhookRuntimeCheck(): Promise<DevhookRuntimeCheckResult>;
