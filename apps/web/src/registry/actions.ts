/**
 * 动作注册表（ui-spec §7.4）：页面只能通过 ActionRef 引用动作，级别与审计集中登记。
 */
import type { IconName } from '../ui/icons';
import { zh } from '../i18n/zh';

export type ActionLevel = 'L1' | 'L2' | 'L3';
export type ActionKind = 'create' | 'read' | 'update' | 'delete' | 'run';
export interface ActionMeta {
  kind: ActionKind;
  /** i18n 字典中的按钮文案键 */
  label: keyof typeof zh.actions;
  /** 危险级别；读取类动作为空 */
  level?: ActionLevel;
  icon?: IconName;
}

export const actions = {
  'hub.create': {
    kind: 'create',
    label: 'hub.create',
    level: 'L1',
    icon: 'plus',
  },
  'hub.open': {
    kind: 'read',
    label: 'hub.open',
    icon: 'server',
  },
  'hub.delete': {
    kind: 'delete',
    label: 'hub.delete',
    level: 'L3',
  },
  'hub.batchDelete': {
    kind: 'delete',
    label: 'hub.batchDelete',
    level: 'L3',
    icon: 'x',
  },
  'hub.access.update': {
    kind: 'update',
    label: 'hub.access.update',
    level: 'L1',
  },
  'hub.statusRefresh': {
    kind: 'read',
    label: 'hub.statusRefresh',
    icon: 'refresh',
  },
  'app.save': {
    kind: 'update',
    label: 'app.save',
    level: 'L1',
  },
  'app.plan': {
    kind: 'read',
    label: 'app.plan',
    level: 'L1',
    icon: 'terminal',
  },
  'app.apply': {
    kind: 'update',
    label: 'app.apply',
    level: 'L2',
  },
  'catalog.detail': {
    kind: 'read',
    label: 'catalog.detail',
    icon: 'info',
  },
  'app.install': {
    kind: 'create',
    label: 'app.install',
    level: 'L2',
    icon: 'download',
  },
  'app.uninstall': {
    kind: 'delete',
    label: 'app.uninstall',
    level: 'L2',
  },
  'app.rollback': {
    kind: 'update',
    label: 'app.rollback',
    level: 'L2',
    icon: 'refresh',
  },
  'app.history': {
    kind: 'read',
    label: 'app.history',
    icon: 'activity',
  },
  'peer.create': {
    kind: 'create',
    label: 'peer.create',
    level: 'L1',
    icon: 'plus',
  },
  'peer.update': {
    kind: 'update',
    label: 'peer.update',
    level: 'L1',
    icon: 'settings',
  },
  'peer.publishSite': {
    kind: 'read',
    label: 'peer.publishSite',
    icon: 'globe',
  },
  'peer.delete': {
    kind: 'delete',
    label: 'peer.delete',
    level: 'L2',
  },
  'peer.disable': {
    kind: 'update',
    label: 'peer.disable',
    level: 'L1',
    icon: 'pause',
  },
  'peer.enable': {
    kind: 'update',
    label: 'peer.enable',
    level: 'L1',
    icon: 'check',
  },
  'peer.exportConfig': {
    kind: 'read',
    label: 'peer.exportConfig',
    icon: 'refresh',
  },
  'peer.rotate': {
    kind: 'update',
    label: 'peer.rotate',
    level: 'L2',
    icon: 'refresh',
  },
  'peer.confirmRotation': {
    kind: 'update',
    label: 'peer.confirmRotation',
    level: 'L1',
    icon: 'check',
  },
  'peer.cancelRotation': {
    kind: 'update',
    label: 'peer.cancelRotation',
    level: 'L1',
    icon: 'x',
  },
  'peer.migrate': {
    kind: 'update',
    label: 'peer.migrate',
    level: 'L1',
    icon: 'arrow',
  },
  'wg.interface.update': {
    kind: 'update',
    label: 'wg.interface.update',
    level: 'L1',
    icon: 'settings',
  },
  'wg.apply': {
    kind: 'update',
    label: 'wg.apply',
    level: 'L2',
    icon: 'refresh',
  },
  'wg.reinstall': {
    kind: 'update',
    label: 'wg.reinstall',
    level: 'L2',
    icon: 'refresh',
  },
  'wg.disable': {
    kind: 'update',
    label: 'wg.disable',
    level: 'L3',
    icon: 'pause',
  },
  'wg.enable': {
    kind: 'update',
    label: 'wg.enable',
    level: 'L2',
    icon: 'check',
  },
  'cert.create': {
    kind: 'create',
    label: 'cert.create',
    level: 'L1',
    icon: 'plus',
  },
  'cert.export': {
    kind: 'read',
    label: 'cert.export',
    level: 'L2',
    icon: 'download',
  },
  'cert.bind': {
    kind: 'update',
    label: 'cert.bind',
    level: 'L2',
    icon: 'server',
  },
  'cert.renew': {
    kind: 'update',
    label: 'cert.renew',
    level: 'L2',
    icon: 'refresh',
  },
  'cert.delete': {
    kind: 'delete',
    label: 'cert.delete',
    level: 'L2',
  },
  'cfDns.account.create': {
    kind: 'create',
    label: 'cfDns.account.create',
    level: 'L1',
    icon: 'plus',
  },
  'cfDns.account.update': {
    kind: 'update',
    label: 'cfDns.account.update',
    level: 'L1',
    icon: 'settings',
  },
  'cfDns.account.delete': {
    kind: 'delete',
    label: 'cfDns.account.delete',
    level: 'L2',
  },
  'cfDns.record.update': {
    kind: 'update',
    label: 'cfDns.record.update',
    level: 'L1',
    icon: 'settings',
  },
  'cfDns.record.delete': {
    kind: 'delete',
    label: 'cfDns.record.delete',
    level: 'L2',
  },
  'tunnel.create': {
    kind: 'create',
    label: 'tunnel.create',
    level: 'L1',
    icon: 'plus',
  },
  'tunnel.update': {
    kind: 'update',
    label: 'tunnel.update',
    level: 'L1',
    icon: 'settings',
  },
  'tunnel.delete': {
    kind: 'delete',
    label: 'tunnel.delete',
    level: 'L2',
  },
  'setting.create': {
    kind: 'create',
    label: 'setting.create',
    level: 'L1',
    icon: 'plus',
  },
  'setting.update': {
    kind: 'update',
    label: 'setting.update',
    level: 'L1',
    icon: 'settings',
  },
  'setting.delete': {
    kind: 'delete',
    label: 'setting.delete',
    level: 'L2',
  },
  'sshKey.create': {
    kind: 'create',
    label: 'sshKey.create',
    level: 'L1',
    icon: 'plus',
  },
  'sshKey.update': {
    kind: 'update',
    label: 'sshKey.update',
    level: 'L1',
    icon: 'settings',
  },
  'sshKey.downloadPrivateKey': {
    kind: 'read',
    label: 'sshKey.downloadPrivateKey',
    level: 'L1',
    icon: 'download',
  },
  'sshKey.copyPublicKey': {
    kind: 'read',
    label: 'sshKey.copyPublicKey',
    level: 'L1',
    icon: 'copy',
  },
  'sshKey.delete': {
    kind: 'delete',
    label: 'sshKey.delete',
    level: 'L2',
  },
  'app.installPublish': {
    kind: 'create',
    label: 'app.installPublish',
    level: 'L1',
    icon: 'download',
  },
  'app.manage': {
    kind: 'read',
    label: 'app.manage',
    icon: 'settings',
  },
  'app.publishSite': {
    kind: 'create',
    label: 'app.publishSite',
    level: 'L1',
    icon: 'plus',
  },
  'site.create': {
    kind: 'create',
    label: 'site.create',
    level: 'L1',
    icon: 'plus',
  },
  'site.update': {
    kind: 'update',
    label: 'site.update',
    level: 'L1',
    icon: 'settings',
  },
  'site.delete': {
    kind: 'delete',
    label: 'site.delete',
    level: 'L2',
  },
  'site.copyAddress': {
    kind: 'read',
    label: 'site.copyAddress',
    icon: 'copy',
  },
  'site.enable': {
    kind: 'update',
    label: 'site.enable',
    level: 'L1',
    icon: 'check',
  },
  'site.disable': {
    kind: 'update',
    label: 'site.disable',
    level: 'L1',
    icon: 'pause',
  },
  'site.clear': {
    kind: 'delete',
    label: 'site.clear',
    level: 'L2',
    icon: 'x',
  },
  'site.takeover': {
    kind: 'create',
    label: 'site.takeover',
    level: 'L2',
    icon: 'download',
  },
  'site.restoreCaddyfile': {
    kind: 'update',
    label: 'site.restoreCaddyfile',
    level: 'L2',
    icon: 'refresh',
  },
  'caddy.service': {
    kind: 'read',
    label: 'caddy.service',
    icon: 'terminal',
  },
  'caddy.reload': {
    kind: 'run',
    label: 'caddy.reload',
    level: 'L2',
    icon: 'refresh',
  },
  'caddy.start': {
    kind: 'run',
    label: 'caddy.start',
    level: 'L2',
    icon: 'play',
  },
  'caddy.export': {
    kind: 'read',
    label: 'caddy.export',
    level: 'L2',
    icon: 'download',
  },
  'agent.installCommand': {
    kind: 'read',
    label: 'agent.installCommand',
    level: 'L1',
    icon: 'download',
  },
  'agent.upgradeCommand': {
    kind: 'read',
    label: 'agent.upgradeCommand',
    level: 'L1',
    icon: 'refresh',
  },
  'agent.remoteUpgrade': {
    kind: 'update',
    label: 'agent.remoteUpgrade',
    level: 'L2',
    icon: 'refresh',
  },
  'agent.rollback': {
    kind: 'update',
    label: 'agent.rollback',
    level: 'L2',
    icon: 'refresh',
  },
  'agent.uninstallCommand': {
    kind: 'read',
    label: 'agent.uninstallCommand',
    level: 'L1',
    icon: 'x',
  },
  'agent.rotateToken': {
    kind: 'update',
    label: 'agent.rotateToken',
    level: 'L3',
    icon: 'refresh',
  },
  'node.mode.open': {
    kind: 'read',
    label: 'node.mode.open',
    icon: 'refresh',
  },
  'node.mode.switch': {
    kind: 'update',
    label: 'node.mode.switch',
    level: 'L2',
    icon: 'refresh',
  },
  'node.diagnostics.check': {
    kind: 'read',
    label: 'node.diagnostics.check',
    icon: 'refresh',
  },
  'node.diagnostics.copyReport': {
    kind: 'read',
    label: 'node.diagnostics.copyReport',
    icon: 'copy',
  },
  'node.diagnostics.openHint': {
    kind: 'read',
    label: 'node.diagnostics.openHint',
    icon: 'arrow',
  },
  'backup.export': {
    kind: 'read',
    label: 'backup.export',
    icon: 'download',
  },
  'backup.import': {
    kind: 'update',
    label: 'backup.import',
    level: 'L3',
    icon: 'download',
  },
  'forward.create': {
    kind: 'create',
    label: 'forward.create',
    level: 'L1',
    icon: 'plus',
  },
  'forward.update': {
    kind: 'update',
    label: 'forward.update',
    level: 'L1',
    icon: 'settings',
  },
  'forward.delete': {
    kind: 'delete',
    label: 'forward.delete',
    level: 'L2',
    icon: 'x',
  },
  'forward.copyCommand': {
    kind: 'read',
    label: 'forward.copyCommand',
    icon: 'copy',
  },
  'forward.toggle': {
    kind: 'update',
    label: 'forward.toggle',
    level: 'L1',
    icon: 'pause',
  },
  'hostOps.processes': {
    kind: 'read',
    label: 'hostOps.processes',
    icon: 'activity',
  },
  'hostOps.firewall': {
    kind: 'read',
    label: 'hostOps.firewall',
    icon: 'shield',
  },
  'hostOps.sshKeys': {
    kind: 'read',
    label: 'hostOps.sshKeys',
    icon: 'key',
  },
  'hostOps.status': {
    kind: 'read',
    label: 'hostOps.status',
    icon: 'refresh',
  },
  // 能力占位（ui-redesign §4.4）：svc.restart 白名单动词待拍板，UI 恒禁用并提示原因；
  // Agent 侧能力落地后放开 rowActionDisabled 即可。
  'hostOps.svcRestart': {
    kind: 'run',
    label: 'hostOps.svcRestart',
    level: 'L2',
    icon: 'refresh',
  },
  // 清除失败状态（2026-11-16 U2）：与重启同级 L2 —— 它不改服务运行状态，
  // 但会让「需要处理」里的条目消失，属于需要确认的写操作。
  // 只对 Hub 自身开放（N-2）：Peer 脚本更新不了，行内按钮对 Peer 目标禁用。
  'hostOps.svcResetFailed': {
    kind: 'run',
    label: 'hostOps.svcResetFailed',
    level: 'L2',
    icon: 'check',
  },
  'hostOps.svcStart': {
    kind: 'run',
    label: 'hostOps.svcStart',
    level: 'L1',
    icon: 'play',
  },
  // 停止用 delete 色调：会中断服务（控制通道单元由 Agent 拒绝，ADR-0027 §5）。
  'hostOps.svcStop': {
    kind: 'delete',
    label: 'hostOps.svcStop',
    level: 'L2',
    icon: 'pause',
  },
  'hostOps.pkgUpgrade': {
    kind: 'run',
    label: 'hostOps.pkgUpgrade',
    level: 'L2',
    icon: 'download',
  },
  'hostOps.pkgAddRepo': {
    kind: 'update',
    label: 'hostOps.pkgAddRepo',
    level: 'L2',
    icon: 'plus',
  },
  'hostOps.vendorDisable': {
    kind: 'delete',
    label: 'hostOps.vendorDisable',
    level: 'L2',
    icon: 'pause',
  },
  'hostOps.vendorEnable': {
    kind: 'update',
    label: 'hostOps.vendorEnable',
    level: 'L1',
    icon: 'play',
  },
  // 卸载云厂商组件不能在面板上恢复，要求输入组件标识确认。
  'hostOps.vendorUninstall': {
    kind: 'delete',
    label: 'hostOps.vendorUninstall',
    level: 'L3',
    icon: 'x',
  },
  'hostOps.svcManage': {
    kind: 'read',
    label: 'hostOps.svcManage',
    icon: 'server',
  },
  'hostOps.svcDisable': {
    kind: 'delete',
    label: 'hostOps.svcDisable',
    level: 'L2',
    icon: 'pause',
  },
  'hostOps.svcEnable': {
    kind: 'update',
    label: 'hostOps.svcEnable',
    level: 'L1',
    icon: 'play',
  },
  'hostOps.fwApply': {
    kind: 'update',
    label: 'hostOps.fwApply',
    level: 'L2',
    icon: 'shield',
  },
  'hostOps.svcLogs': {
    kind: 'read',
    label: 'hostOps.svcLogs',
    icon: 'terminal',
  },
  'hostOps.cronAdd': {
    kind: 'create',
    label: 'hostOps.cronAdd',
    level: 'L1',
    icon: 'plus',
  },
  'hostOps.cronEdit': {
    kind: 'update',
    label: 'hostOps.cronEdit',
    level: 'L1',
    icon: 'settings',
  },
  'hostOps.cronToggle': {
    kind: 'update',
    label: 'hostOps.cronToggle',
    icon: 'check',
  },
  'hostOps.cronRemove': {
    kind: 'delete',
    label: 'hostOps.cronRemove',
    level: 'L2',
    icon: 'x',
  },
  'hostOps.fwConfirm': {
    kind: 'run',
    label: 'hostOps.fwConfirm',
    icon: 'check',
  },
  'hostOps.fwInstallNft': {
    kind: 'run',
    label: 'hostOps.fwInstallNft',
    level: 'L2',
    icon: 'download',
  },
  'hostOps.fwClosePublicSsh': {
    kind: 'update',
    label: 'hostOps.fwClosePublicSsh',
    level: 'L2',
    icon: 'shield',
  },
  'hostOps.keyAdd': {
    kind: 'create',
    label: 'hostOps.keyAdd',
    level: 'L1',
    icon: 'plus',
  },
  'hostOps.keyRemove': {
    kind: 'delete',
    label: 'hostOps.keyRemove',
    level: 'L2',
    icon: 'x',
  },
  'hostOps.sshSetAuth': {
    kind: 'update',
    label: 'hostOps.sshSetAuth',
    level: 'L2',
    icon: 'shield',
  },
  'hostOps.onboard': {
    kind: 'update',
    label: 'hostOps.onboard',
    level: 'L1',
    icon: 'terminal',
  },
  'hostOps.probe': {
    kind: 'read',
    label: 'hostOps.probe',
    icon: 'refresh',
  },
  'hostOps.peerReonboard': {
    kind: 'update',
    label: 'hostOps.peerReonboard',
    level: 'L1',
    icon: 'refresh',
  },
  'hostOps.peerDisconnect': {
    kind: 'delete',
    label: 'hostOps.peerDisconnect',
    level: 'L2',
    icon: 'x',
  },
  'hostOps.peerUpgradeScript': {
    kind: 'update',
    label: 'hostOps.peerUpgradeScript',
    level: 'L2',
    icon: 'refresh',
  },
  'hostOps.tuneSwap': {
    kind: 'update',
    label: 'hostOps.tuneSwap',
    level: 'L2',
    icon: 'settings',
  },
  'hostOps.tuneBbr': {
    kind: 'update',
    label: 'hostOps.tuneBbr',
    level: 'L2',
    icon: 'activity',
  },
  'hostOps.tuneJournal': {
    kind: 'update',
    label: 'hostOps.tuneJournal',
    level: 'L2',
    icon: 'settings',
  },
  'hostOps.tuneApt': {
    kind: 'update',
    label: 'hostOps.tuneApt',
    level: 'L2',
    icon: 'settings',
  },
} as const satisfies Record<string, ActionMeta>;

export type ActionId = keyof typeof actions;
export type ActionRef = { readonly id: ActionId };

export function action(id: ActionId): ActionRef {
  return { id };
}

export function actionMeta(ref: ActionRef): ActionMeta {
  return actions[ref.id];
}

export function actionLabel(ref: ActionRef): string {
  return zh.actions[actions[ref.id].label];
}
