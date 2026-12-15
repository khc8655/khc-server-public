import type { DiagnosticCheck, DiagnosticHint } from '@khc/contracts';

export interface PlaybookStep {
  text: string;
  command?: string;
}

export interface PlaybookLink {
  label: string;
  to: string;
}

export interface DiagnosticPlaybook {
  rootCause: string;
  impact: string;
  causes: string[];
  steps: PlaybookStep[];
  links: PlaybookLink[];
  isUnknownAdapter: boolean;
}

const APP_DISPLAY_LABELS: Record<string, string> = {
  'caddy-site': '应用站点',
  wireguard: '内网穿透',
  'port-forward': '端口转发',
};

const VALID_UNIT_RE = /^[a-zA-Z0-9@_.:-]+\.service$/;
const UNIT_CMD_RE = /systemctl\s+(?:start|restart|reload)\s+([a-zA-Z0-9@_.:-]+\.service)/;

/** 提取检查项关联的应用标识，兼容 `wireguard（apply_failed）`、`caddy-site rev 3` 与多应用列表。 */
export function extractAppsFromCheck(check: DiagnosticCheck): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const push = (slug: string | undefined | null) => {
    if (!slug || seen.has(slug)) return;
    seen.add(slug);
    result.push(slug);
  };

  if (check.app && /^[a-z][a-z0-9-]{0,31}$/.test(check.app)) {
    push(check.app);
  }
  const rawApps = check.evidence?.apps;
  if (typeof rawApps === 'string') {
    for (const part of rawApps.split(/[、,;]+/)) {
      const match = part.match(/^\s*([a-z][a-z0-9-]{0,31})/);
      if (match?.[1]) push(match[1]);
    }
  }
  return result;
}

export function formatPendingAppsTitle(check: DiagnosticCheck): string {
  const apps = extractAppsFromCheck(check);
  if (apps.length === 0) return check.title;
  const known = apps.filter((slug) => Object.prototype.hasOwnProperty.call(APP_DISPLAY_LABELS, slug));
  if (known.length === 0) return check.title;
  return `${known.map((slug) => APP_DISPLAY_LABELS[slug] ?? slug).join('、')}：${check.title}`;
}

export function formatPendingDetail(check: DiagnosticCheck): string {
  if (check.code !== 'khc.config.pending_apply' || !check.detail) return check.detail;
  return check.detail.replace(
    /\b(caddy-site|wireguard|port-forward)\b/g,
    (key) => `${APP_DISPLAY_LABELS[key] ?? key}（${key}）`,
  );
}

export function resolveHubRoute(route: string, hubId: string): string {
  return route.replace(/:hubId/g, encodeURIComponent(hubId));
}

function appNavLinks(encHubId: string, apps: string[]): PlaybookLink[] {
  const links: PlaybookLink[] = [];
  const seen = new Set<string>();
  const push = (link: PlaybookLink) => {
    if (seen.has(link.to)) return;
    seen.add(link.to);
    links.push(link);
  };
  for (const app of apps) {
    if (app === 'wireguard') {
      push({ label: '前往内网穿透页', to: `/hubs/${encHubId}/wireguard` });
    } else if (app === 'caddy-site') {
      push({ label: '前往应用站点页', to: `/hubs/${encHubId}/sites` });
    } else if (app === 'port-forward') {
      push({ label: '前往内网穿透（端口转发）', to: `/hubs/${encHubId}/wireguard` });
    }
  }
  return links;
}

function dedupeLinks(links: PlaybookLink[]): PlaybookLink[] {
  const out: PlaybookLink[] = [];
  const seen = new Set<string>();
  for (const link of links) {
    if (!link.to || seen.has(link.to)) continue;
    seen.add(link.to);
    out.push(link);
  }
  return out;
}

function unitLogsLink(encHubId: string, unit: string): PlaybookLink {
  return {
    label: `查看 ${unit} 日志`,
    to: `/hubs/${encHubId}/ops?unit=${encodeURIComponent(unit)}`,
  };
}

function sanitizeLegacyStepText(text: string): string {
  return text.includes('对比 rev 与 appliedRev') ? '确认当前挂起模块及最近应用报错' : text;
}

function buildPendingApplyPlaybook(
  encHubId: string,
  check: DiagnosticCheck,
  hint: DiagnosticHint | null,
): DiagnosticPlaybook {
  const apps = extractAppsFromCheck(check);
  const rawDetail = check.detail ?? '';
  const failedCount = Number(check.evidence?.failed ?? 0);
  const errorCode = typeof check.evidence?.errorCode === 'string' ? check.evidence.errorCode : '';
  const isFailed = failedCount > 0 || Boolean(errorCode) || /apply_failed|失败/.test(rawDetail);

  const unitMatch = rawDetail.match(UNIT_CMD_RE);
  const failedUnit = unitMatch?.[1] && VALID_UNIT_RE.test(unitMatch[1]) ? unitMatch[1] : null;
  const isWg = apps.includes('wireguard') || Boolean(failedUnit?.startsWith('wg-quick@'));

  const links: PlaybookLink[] = [];
  if (failedUnit) links.push(unitLogsLink(encHubId, failedUnit));
  links.push(...appNavLinks(encHubId, apps));

  if (!isFailed) {
    const cleanSteps: PlaybookStep[] = (hint?.checks ?? [])
      .map((item) => ({
        text: sanitizeLegacyStepText(item.text),
        ...(item.command ? { command: item.command } : {}),
      }))
      .filter((item) => item.text.length > 0);
    return {
      rootCause: formatPendingDetail(check) || hint?.summary || '',
      impact: hint?.impact || formatPendingDetail(check) || '',
      causes: ['配置已保存到控制面仓库，尚未点击「立即生效」下发到节点'],
      steps:
        cleanSteps.length > 0
          ? cleanSteps
          : [
              { text: '进入对应应用页面点击「立即生效」完成下发' },
              { text: '确认节点 Agent 运行正常', command: 'systemctl status khc-agent --no-pager' },
            ],
      links: dedupeLinks(links),
      isUnknownAdapter: false,
    };
  }

  const causes: string[] = [];
  if (errorCode === 'sync_deadline_exceeded' || /sync_deadline_exceeded|超时/.test(rawDetail)) {
    causes.push('同步 12 秒超时，常见于首次安装依赖耗时较长');
  }
  if (errorCode === 'hub_unreachable' || /hub_unreachable|unreachable|不可达/.test(rawDetail)) {
    causes.push('控制面与节点之间的直连或隧道请求超时');
  }
  if (
    errorCode === 'wireguard_dir_missing' ||
    errorCode === 'wireguard_dir_readonly' ||
    /wireguard_dir_missing|wireguard_dir_readonly|Read-only file system.*wireguard|\/etc\/wireguard/.test(rawDetail)
  ) {
    causes.push('/etc/wireguard 目录缺失或在 Agent 沙箱内为只读（常见于装完组件后未重启 khc-agent）');
  }
  if (isWg && /Permission denied|apparmor|wg-quick strip/i.test(rawDetail)) {
    causes.push('系统 AppArmor（如 Ubuntu 26.04 的 wg-quick/wg 策略）拦截了非 /etc/wireguard 目录下的临时文件读取');
  }
  if (isWg) {
    causes.push(
      '缺少 iptables 等运行依赖导致 PostUp 失败',
      'UDP 端口冲突或旧单元 failed 状态阻塞',
      '受限容器内核不支持 wireguard',
    );
  } else {
    causes.push('服务配置语法错误、端口被占用或运行依赖缺失');
  }

  const steps: PlaybookStep[] = [];
  if (failedUnit) {
    steps.push(
      { text: `查看 ${failedUnit} 单元状态`, command: `systemctl status ${failedUnit} --no-pager` },
      { text: `查看 ${failedUnit} 最近日志`, command: `journalctl -u ${failedUnit} -n 50 --no-pager` },
    );
  } else {
    steps.push({
      text: '查看节点 Agent 最近下发日志',
      command: 'journalctl -u khc-agent -n 50 --no-pager',
    });
  }
  if (isWg) {
    steps.push(
      { text: '确认 wg、wg-quick 与 iptables 命令完整可用', command: 'which wg wg-quick iptables' },
      { text: '检查 WireGuard 接口状态与 UDP 端口占用', command: 'wg show; ss -lunp | grep 51820' },
    );
  }

  return {
    rootCause: formatPendingDetail(check) || hint?.summary || '',
    impact: hint?.impact || '配置未能应用到节点，服务仍维持旧配置或异常状态。',
    causes,
    steps,
    links: dedupeLinks(links),
    isUnknownAdapter: false,
  };
}

type AdapterPlaybookBuilder = (encHubId: string, check: DiagnosticCheck) => Omit<DiagnosticPlaybook, 'isUnknownAdapter'>;

const ADAPTER_PLAYBOOKS: Record<string, AdapterPlaybookBuilder> = {
  'khc.wireguard.missing_deps': (enc, check) => ({
    rootCause: check.detail,
    impact: 'WireGuard 缺少运行所需系统组件，wg-quick 启动或防火墙规则将失败。',
    causes: [
      '系统缺少 wireguard-tools（wg / wg-quick）或 iptables 命令',
      '曾手动精简系统包导致依赖被移除',
    ],
    steps: [
      { text: '检查 wg、wg-quick 与 iptables 是否存在', command: 'which wg wg-quick iptables' },
      { text: '查看当前依赖版本信息', command: 'wg --version && iptables --version' },
    ],
    links: [
      { label: '前往内网穿透页「接口设置 → 高级」执行「重新安装」', to: `/hubs/${enc}/wireguard` },
      { label: '前往组件管理', to: `/hubs/${enc}/settings?tab=components` },
    ],
  }),

  'khc.wireguard.interface_down': (enc, check) => {
    const iface =
      typeof check.evidence?.interface === 'string' && /^[a-zA-Z0-9_-]{1,15}$/.test(check.evidence.interface)
        ? check.evidence.interface
        : 'khc0';
    const unit = `wg-quick@${iface}.service`;
    return {
      rootCause: check.detail,
      impact: 'WireGuard 隧道与私网互通已中断。',
      causes: [
        '缺少 iptables 或内核模块支持，导致 PostUp / 启动失败',
        '旧的 failed systemd 状态未重置，或配置文件存在冲突',
      ],
      steps: [
        { text: `检查 ${unit} 运行状态`, command: `systemctl status ${unit} --no-pager` },
        { text: `查看 ${unit} 报错日志`, command: `journalctl -u ${unit} -n 50 --no-pager` },
        { text: '确认网卡是否存在与核心内核支持', command: `ip link show ${iface}; modinfo wireguard` },
      ],
      links: [
        unitLogsLink(enc, unit),
        { label: '前往内网穿透页', to: `/hubs/${enc}/wireguard` },
      ],
    };
  },

  'khc.wireguard.wireguard_dir_missing': (enc, check) => ({
    rootCause: check.detail,
    impact: '无法写入 WireGuard 配置文件，应用配置与拉起接口会失败。',
    causes: ['/etc/wireguard 目录不存在或权限不正确', '系统未安装 WireGuard 基础包'],
    steps: [
      { text: '检查 /etc/wireguard 目录权限与内容', command: 'ls -ld /etc/wireguard' },
      { text: '补建目录并重启 khc-agent 刷新沙箱挂载', command: 'sudo install -d -m 0700 /etc/wireguard && sudo systemctl restart khc-agent' },
    ],
    links: [{ label: '前往内网穿透页安装/修复', to: `/hubs/${enc}/wireguard` }],
  }),

  'khc.wireguard.wireguard_dir_readonly': (enc, check) => ({
    rootCause: check.detail,
    impact: 'Agent 沙箱对 /etc/wireguard 为只读挂载，下发 WireGuard 配置会触发 Read-only file system 失败。',
    causes: [
      'khc-agent 启动时 /etc/wireguard 尚不存在，systemd 跳过了 ReadWritePaths=-/etc/wireguard 挂载',
      '通过组件安装 wireguard-tools 后尚未重启 khc-agent 刷新 mount namespace',
    ],
    steps: [
      { text: '确认 unit 的 ReadWritePaths 包含 /etc/wireguard', command: 'grep ReadWritePaths /etc/systemd/system/khc-agent.service' },
      { text: '重启 khc-agent 刷新沙箱只读挂载', command: 'sudo systemctl restart khc-agent' },
    ],
    links: [{ label: '前往内网穿透页自动修复', to: `/hubs/${enc}/wireguard` }],
  }),

  'khc.wireguard.port_conflict': (enc, check) => ({
    rootCause: check.detail,
    impact: 'WireGuard 监听端口被其它进程占用，接口无法绑定。',
    causes: ['主机上有残留 wg 接口或其他进程占用相同 UDP 端口'],
    steps: [
      { text: '查看监听 UDP 端口的进程', command: 'ss -lunp | grep 51820' },
      { text: '列出所有 WireGuard 相关单元', command: 'systemctl list-units "wg-quick@*" --all --no-pager' },
    ],
    links: [
      { label: '前往内网穿透页调整监听端口', to: `/hubs/${enc}/wireguard` },
      { label: '查看系统服务', to: `/hubs/${enc}/ops?seg=services` },
    ],
  }),

  'khc.wireguard.orphan_unit': (enc, check) => ({
    rootCause: check.detail,
    impact: '节点残留未纳管的 wg-quick systemd 单元，可能继续占用端口或路由。',
    causes: ['历史上创建了非当前配置的 WireGuard 接口且未清理'],
    steps: [
      { text: '查看所有 wg-quick 单元与配置文件', command: 'systemctl list-units "wg-quick@*" --all --no-pager && ls -la /etc/wireguard' },
    ],
    links: [
      { label: '前往内网穿透页清理或重新下发', to: `/hubs/${enc}/wireguard` },
      { label: '查看系统服务', to: `/hubs/${enc}/ops?seg=services` },
    ],
  }),

  'khc.wireguard.rotation_stuck': (enc, check) => ({
    rootCause: check.detail,
    impact: 'Peer 密钥轮换超时未完成，旧密钥若被清理将影响连接。',
    causes: ['Peer 端未能自动应用新密钥或长期未回连'],
    steps: [{ text: '查看当前 Peer 握手状态', command: 'wg show all latest-handshakes' }],
    links: [{ label: '前往内网穿透页查看 Peer 状态', to: `/hubs/${enc}/wireguard` }],
  }),

  'khc.caddy-site.inactive': (enc, check) => ({
    rootCause: check.detail,
    impact: 'Caddy 服务未处于运行态，所有反代与静态站点不可访问。',
    causes: ['Caddy 被手动停止、崩溃退出或开机未启动'],
    steps: [
      { text: '查看 caddy.service 状态与日志', command: 'systemctl status caddy.service --no-pager && journalctl -u caddy.service -n 50 --no-pager' },
    ],
    links: [
      unitLogsLink(enc, 'caddy.service'),
      { label: '前往应用站点页', to: `/hubs/${enc}/sites` },
    ],
  }),

  'khc.caddy-site.config_failed': (enc, check) => ({
    rootCause: check.detail,
    impact: 'Caddyfile 校验未通过，新站点配置未加载。',
    causes: ['证书文件路径无效或域名/反代规则语法有误', '监听端口与其它服务冲突'],
    steps: [
      { text: '验证当前 Caddyfile 语法', command: 'caddy validate --config /etc/caddy/Caddyfile' },
      { text: '查看 Caddy 最近报错日志', command: 'journalctl -u caddy.service -n 50 --no-pager' },
    ],
    links: [
      unitLogsLink(enc, 'caddy.service'),
      { label: '前往应用站点页排查配置', to: `/hubs/${enc}/sites` },
    ],
  }),

  'khc.caddy-site.upstream_down': (enc, check) => ({
    rootCause: check.detail,
    impact: '站点的后端上游服务无响应，外部请求将返回 502。',
    causes: ['后端应用进程已退出或未在配置端口监听', '本地防火墙阻断回环或内网流量'],
    steps: [
      { text: '检查本机监听端口与后端服务', command: 'ss -ltnp' },
    ],
    links: [
      { label: '前往应用站点页', to: `/hubs/${enc}/sites` },
      { label: '查看系统服务与端口', to: `/hubs/${enc}/ops?seg=services` },
    ],
  }),

  'khc.caddy-site.port_conflict': (enc, check) => ({
    rootCause: check.detail,
    impact: '80/443 或自定义监听端口被非 Caddy 进程占用，站点无法监听。',
    causes: ['系统同时运行 nginx/apache2 或其它 Web 服务占用了端口'],
    steps: [
      { text: '查看占用 80/443 端口的进程', command: 'ss -ltnp | grep -E ":80\\b|:443\\b"' },
    ],
    links: [
      { label: '查看主机进程与服务', to: `/hubs/${enc}/ops?seg=processes` },
      { label: '前往应用站点页', to: `/hubs/${enc}/sites` },
    ],
  }),

  'khc.port-forward.unit_failed': (enc, check) => {
    const missingSocat = check.evidence?.reason === 'socat_missing';
    return {
      rootCause: check.detail,
      impact: '端口转发服务异常，配置的部分转发表条目未生效。',
      causes: missingSocat
        ? ['节点未安装 socat 工具，无法拉起转发单元']
        : ['转发监听端口冲突，或目标地址/端口不可达导致 systemd 单元退出'],
      steps: missingSocat
        ? [{ text: '确认 socat 是否安装', command: 'command -v socat && socat -V' }]
        : [
            { text: '列出所有 khc-fwd 单元状态', command: 'systemctl list-units "khc-fwd-*" --all --no-pager' },
            { text: '查看端口占用', command: 'ss -tulnp' },
          ],
      links: [
        { label: '前往内网穿透页查看端口转发', to: `/hubs/${enc}/wireguard` },
        { label: '查看系统服务', to: `/hubs/${enc}/ops?seg=services` },
      ],
    };
  },

  'khc.certificates.expiring': (enc, check) => ({
    rootCause: check.detail,
    impact: '证书即将到期或已过期，到期后 HTTPS 访问将被浏览器拦截。',
    causes: ['自动续期未执行、DNS 凭据失效，或未同步最新证书到节点'],
    steps: [{ text: '核对全局证书库中对应证书的到期日与同步状态' }],
    links: [
      { label: '前往全局证书库续期或同步', to: '/settings?tab=certs' },
      { label: '查看节点证书状态', to: `/hubs/${enc}/sites?tab=certs` },
    ],
  }),

  'khc.certificates.acme_failed': (enc, check) => ({
    rootCause: check.detail,
    impact: '节点本地 ACME 自动签发或续期失败，旧证书耗尽后将失效。',
    causes: ['域名解析未生效或 80 端口不可从公网访问', 'Cloudflare DNS API 令牌权限不足'],
    steps: [
      { text: '检查节点本机 80 端口监听情况', command: 'ss -ltnp | grep :80' },
    ],
    links: [
      { label: '前往全局证书库检查', to: '/settings?tab=certs' },
      { label: '前往节点证书分段', to: `/hubs/${enc}/sites?tab=certs` },
    ],
  }),

  'khc.certificates.tls_cert_expiring': (enc, check) => ({
    rootCause: check.detail,
    impact: 'Agent 的 HTTPS 接入证书即将过期，控制面连接可能会校验失败。',
    causes: ['Agent 证书长期未续期或域名已变更未重新安装'],
    steps: [
      {
        text: '查看节点 Agent TLS 证书到期时间',
        command: 'openssl x509 -in /etc/khc-agent/cert.pem -noout -dates',
      },
    ],
    links: [{ label: '前往节点设置更新接入证书', to: `/hubs/${enc}/settings` }],
  }),

  'khc.certificates.tls_cert_expired': (enc, check) => ({
    rootCause: check.detail,
    impact: 'Agent HTTPS 接入证书已过期，节点通信随时可能中断。',
    causes: ['Agent 证书过期未替换或节点时钟偏差过大'],
    steps: [
      {
        text: '检查 Agent 证书有效期与系统当前时间',
        command: 'date -u && openssl x509 -in /etc/khc-agent/cert.pem -noout -dates',
      },
    ],
    links: [{ label: '前往节点设置重新生成或更新证书', to: `/hubs/${enc}/settings` }],
  }),

  'khc.host-ops.ssh_bruteforce': (enc, check) => ({
    rootCause: check.detail,
    impact: '近 24 小时 SSH 遭受频繁暴力破解尝试，存在弱口令被撞库风险。',
    causes: ['公网暴露 22 端口且仍开启密码登录', '未启用 fail2ban 或防火墙来源限制'],
    steps: [
      { text: '统计最近 SSH 认证失败来源 IP', command: 'journalctl -u ssh -u sshd --since "24 hours ago" --no-pager | grep -iE "Failed|Invalid user" | tail -n 30' },
    ],
    links: [
      { label: '前往 SSH 访问管理（建议仅允许密钥登录）', to: `/hubs/${enc}/ops?seg=keys` },
      { label: '前往防火墙配置规则', to: `/hubs/${enc}/ops?seg=firewall` },
    ],
  }),

  'khc.host.disk_full': (enc, check) => ({
    rootCause: check.detail,
    impact: '磁盘剩余空间不足，可能导致日志写入失败、服务异常退出或部署中断。',
    causes: ['系统日志（journald）、应用容器镜像或缓存文件占满磁盘'],
    steps: [
      { text: '查看各挂载分区使用率', command: 'df -h' },
      { text: '统计根目录大目录占用与 journal 体积', command: 'du -xhd 1 /var | sort -hr | head -n 10; journalctl --disk-usage' },
    ],
    links: [{ label: '查看系统优化与运行状态', to: `/hubs/${enc}/ops?seg=tune` }],
  }),

  'khc.host.memory_low': (enc, check) => ({
    rootCause: check.detail,
    impact: '可用物理内存偏低，继续增长可能触发系统 OOM 杀进程。',
    causes: ['业务进程内存增长或未配置足够的 Swap 缓冲'],
    steps: [
      { text: '查看当前内存与 Swap 占用', command: 'free -h' },
      { text: '按内存占用排行进程', command: 'ps aux --sort=-%mem | head -n 15' },
    ],
    links: [
      { label: '查看进程占用', to: `/hubs/${enc}/ops?seg=processes` },
      { label: '前往系统优化（Swap 配置）', to: `/hubs/${enc}/ops?seg=tune` },
    ],
  }),

  'khc.host.memory_pressure': (enc, check) => ({
    rootCause: check.detail,
    impact: '系统内存 PSI 压力持续升高，响应延迟会明显增大。',
    causes: ['物理内存接近上限且内存回收频繁'],
    steps: [
      { text: '查看内存与 PSI 指标', command: 'free -h && cat /proc/pressure/memory' },
    ],
    links: [
      { label: '查看高内存进程', to: `/hubs/${enc}/ops?seg=processes` },
      { label: '前往系统优化（Swap）', to: `/hubs/${enc}/ops?seg=tune` },
    ],
  }),

  'khc.host.oom_killed': (enc, check) => ({
    rootCause: check.detail,
    impact: '系统已发生 OOM Killer 强杀进程事件，相关服务出现过中断。',
    causes: ['进程内存超出节点物理内存与 Swap 总和'],
    steps: [
      { text: '检索最近内核 OOM 强杀记录', command: 'journalctl -k --since "24 hours ago" --no-pager | grep -i "out of memory\\|killed process"' },
    ],
    links: [
      { label: '查看进程占用', to: `/hubs/${enc}/ops?seg=processes` },
      { label: '前往系统优化配置 Swap', to: `/hubs/${enc}/ops?seg=tune` },
    ],
  }),

  'khc.host.units_failed': (enc, check) => {
    const rawUnits = typeof check.evidence?.units === 'string' ? check.evidence.units : '';
    const firstUnit = rawUnits
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .find((s) => VALID_UNIT_RE.test(s));
    const links: PlaybookLink[] = [];
    if (firstUnit) links.push(unitLogsLink(enc, firstUnit));
    links.push({ label: '前往主机服务面板', to: `/hubs/${enc}/ops?seg=services` });
    return {
      rootCause: check.detail,
      impact: '存在处于 failed 状态的 systemd 单元，对应后台能力不可用。',
      causes: ['服务配置有误、依赖资源缺失或多次异常退出进入 failed 状态'],
      steps: [
        { text: '列出所有失败的 systemd 单元', command: 'systemctl --failed --no-pager' },
        ...(firstUnit
          ? [{ text: `查看 ${firstUnit} 最近日志`, command: `journalctl -u ${firstUnit} -n 50 --no-pager` }]
          : []),
      ],
      links,
    };
  },

  'khc.host.reboot_required': (enc, check) => ({
    rootCause: check.detail,
    impact: '内核或关键系统库已完成升级，重启前仍运行旧版本并存在标记提示。',
    causes: ['apt/系统安全更新替换了内核或 libc 等核心组件'],
    steps: [
      { text: '确认系统重启标记与待生效更新', command: 'cat /var/run/reboot-required.pkgs 2>/dev/null || ls -l /var/run/reboot-required' },
    ],
    links: [{ label: '查看系统优化与服务状态', to: `/hubs/${enc}/ops?seg=services` }],
  }),

  'khc.host.fs_readonly': (enc, check) => ({
    rootCause: check.detail,
    impact: '关键文件系统处于只读挂载状态，配置写入、日志持久化与服务重启都会失败。',
    causes: ['底层磁盘 I/O 错误触发内核保护性重挂为 ro，或容器受限挂载'],
    steps: [
      { text: '检查只读挂载点及最近磁盘内核报错', command: 'mount | grep "(ro"; dmesg -T | tail -n 30' },
    ],
    links: [{ label: '查看主机服务状态', to: `/hubs/${enc}/ops?seg=services` }],
  }),
};

/** 为检查项生成结构化诊断说明与可跳转操作；未知第三方适配器保持 `isUnknownAdapter: true`。 */
export function resolveDiagnosticPlaybook(
  hubId: string,
  check: DiagnosticCheck,
  hint: DiagnosticHint | null,
): DiagnosticPlaybook {
  const enc = encodeURIComponent(hubId);
  if (check.code === 'khc.config.pending_apply') {
    return buildPendingApplyPlaybook(enc, check, hint);
  }

  if (hint) {
    const links: PlaybookLink[] = [];
    for (const fix of hint.fixes) {
      if (fix.route) {
        links.push({ label: fix.label, to: resolveHubRoute(fix.route, hubId) });
      }
    }
    if (check.code === 'khc.agent.version_unsupported') {
      links.push({ label: '前往节点设置升级 Agent', to: `/hubs/${enc}/settings` });
    }
    return {
      rootCause: hint.summary || check.detail,
      impact: check.detail || hint.impact,
      causes: hint.causes,
      steps: hint.checks.map((item) => ({
        text: item.text,
        ...(item.command ? { command: item.command } : {}),
      })),
      links: dedupeLinks(links),
      isUnknownAdapter: false,
    };
  }

  const adapterBuilder = ADAPTER_PLAYBOOKS[check.code];
  if (adapterBuilder) {
    const built = adapterBuilder(enc, check);
    return {
      ...built,
      links: dedupeLinks(built.links),
      isUnknownAdapter: false,
    };
  }

  return {
    rootCause: check.detail,
    impact: check.detail,
    causes: [],
    steps: [],
    links: [],
    isUnknownAdapter: true,
  };
}
