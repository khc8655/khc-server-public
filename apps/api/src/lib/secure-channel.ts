import type { Env } from '../types';
import { AppError } from './errors';

/**
 * 控制通道安全约束：证书私钥（`$cert`）、DNS 凭据（`$dnsCred`）、运行用户口令（`runtimePassword`）
 * 以及私钥/预共享密钥字段会以明文放进请求或响应体。HMAC 只保证请求未被篡改，不提供保密性，
 * 因此生产环境下节点存在明文 `http://` 候选通道时一律拒绝。
 */

const SECRET_FIELD_KEYS = new Set([
  'runtimepassword',
  'privatekey',
  'private_key',
  'presharedkey',
  'preshared_key',
]);

/** 会向节点下发或从节点回传私钥材料的动作名 */
const SECRET_RETURN_ACTIONS = new Set([
  'client_config',
  'peer_install_script',
  'rotate_peer',
]);

/** 配置/参数里是否含有会被展开成密钥材料或明文传递的敏感字段。 */
export function containsSecretRefs(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsSecretRefs);
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.$cert === 'string' || typeof record.$dnsCred === 'string') return true;
    for (const [key, item] of Object.entries(record)) {
      if (SECRET_FIELD_KEYS.has(key.toLowerCase()) && typeof item === 'string' && item.trim().length > 0) {
        return true;
      }
      if (containsSecretRefs(item)) return true;
    }
  }
  return false;
}

/** 动作本身是否涉及私钥材料传输（数据驱动判定，不按应用名分支）。 */
export function isSecretBearingAction(action: string): boolean {
  return SECRET_RETURN_ACTIONS.has(action);
}

function isHttps(url: string): boolean {
  return /^https:\/\//i.test(url);
}

/**
 * 含密钥引用/明文敏感字段且节点存在明文候选通道（直连或隧道入口为 http://）时抛 400 `insecure_channel_secret`。
 * `ENVIRONMENT=development` 放行，方便本机用 http://127.0.0.1 调试。
 */
export function assertSecureChannelForSecrets(
  env: Pick<Env, 'ENVIRONMENT'>,
  node: { endpoint: string; tunnelEndpoint: string | null },
  ...values: unknown[]
): void {
  assertSecureChannel(env, node, values.some(containsSecretRefs));
}

/**
 * 请求体本身就是密钥材料（如把证书 PEM/私钥直接安装到节点、下发应用 secret 参数等）时使用：
 * 调用方明确知道这里有敏感内容。
 */
export function assertSecureChannelForRawSecrets(
  env: Pick<Env, 'ENVIRONMENT'>,
  node: { endpoint: string; tunnelEndpoint: string | null },
): void {
  assertSecureChannel(env, node, true);
}

function assertSecureChannel(
  env: Pick<Env, 'ENVIRONMENT'>,
  node: { endpoint: string; tunnelEndpoint: string | null },
  hasSecrets: boolean,
): void {
  if (env.ENVIRONMENT === 'development') return;
  if (!hasSecrets) return;
  const plain = [node.endpoint, node.tunnelEndpoint].filter(
    (url): url is string => typeof url === 'string' && url.length > 0 && !isHttps(url),
  );
  if (plain.length === 0) return;
  throw new AppError(
    400,
    'insecure_channel_secret',
    '该节点的控制通道含明文 http 入口，不会传输证书私钥、口令或密钥材料；请把入口改为 https（可信证书直连）或使用隧道后重试',
    undefined,
    { plainEndpoints: plain.length },
  );
}
