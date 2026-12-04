export interface AppPageMeta {
  title?: string;
  defaults?: Record<string, unknown>;
}

const APP_META: Record<string, AppPageMeta> = {};

/** 应用页面元数据按需注册；不急加载全部 apps 页面模块。 */
export function getAppMeta(app: string): AppPageMeta {
  return APP_META[app] ?? {};
}
