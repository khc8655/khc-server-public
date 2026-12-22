/**
 * 设置 → 应用管理（R1 / B3）。
 *
 * 应用定义只读来自仓库内置签名清单；这里提供清单摘要浏览（点行展开详情抽屉），
 * 以及控制面凭据管理（只写不读）、控制面步骤摘要、外部来源展示。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  appSecretKey,
  type AppManifest,
  type AppManifestSecretStatus,
} from '@khc/contracts';
import {
  appManifestSecretsQueryOptions,
  appManifestsQueryOptions,
} from '../../data/appManifests';
import { deleteSetting, putSetting } from '../../data/settings';
import {
  runtimeLabel,
  suggestedAllowHostsForSecret,
  toAppView,
  type AppView,
} from '../../data/manifestApps';
import { formatAbsoluteTime } from '../../i18n/format';
import { toErrorText } from '../../i18n/errors';
import {
  Badge,
  Banner,
  Button,
  Card,
  Drawer,
  Field,
  InlineError,
  KeyValue,
  Row,
  Skeleton,
  Stack,
  Table,
  TextInput,
  useToast,
  type ColumnDef,
  type KeyValueItem,
} from '../../ui';
import { zh } from '../../i18n/zh';

interface SecretEditState {
  name: string;
  value: string;
  allowHostsText: string;
  revealed: boolean;
  error: string | null;
  busy: boolean;
}

function message(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function hookHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '—';
  }
}

function shortSha(sha: string | undefined): string {
  return sha ? `${sha.slice(0, 12)}…` : '—';
}

export function AppManifests() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const query = useQuery(appManifestsQueryOptions());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [secretEdit, setSecretEdit] = useState<SecretEditState | null>(null);
  const [secretDeleteName, setSecretDeleteName] = useState<string | null>(null);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const autoOpenedRef = useRef(false);

  const rows = query.data ?? [];
  const viewsById = useMemo(() => {
    const map = new Map<string, AppView>();
    for (const row of rows) {
      map.set(row.id, toAppView(row));
    }
    return map;
  }, [rows]);

  const openDetail = (item: AppManifest) => {
    setSecretEdit(null);
    setSecretDeleteName(null);
    setDrawerError(item.invalid ? (item.error ?? '清单格式异常') : null);
    setSelectedId(item.id);
  };

  const closeDetail = () => {
    setSecretEdit(null);
    setSecretDeleteName(null);
    setDrawerError(null);
    setSelectedId(null);
  };

  // 支持从错误提示「去配置凭据」携带 `?manifest=<id>` 直达对应详情抽屉。
  useEffect(() => {
    if (autoOpenedRef.current || rows.length === 0 || selectedId) return;
    if (typeof window === 'undefined') return;
    const targetId = new URLSearchParams(window.location.search).get('manifest');
    if (!targetId) return;
    const matched = rows.find((item) => item.id === targetId);
    if (matched) {
      autoOpenedRef.current = true;
      openDetail(matched);
    }
  }, [rows, selectedId]);

  const selectedItem = useMemo(
    () => (selectedId ? rows.find((item) => item.id === selectedId) ?? null : null),
    [selectedId, rows],
  );
  const selectedView = selectedItem ? (viewsById.get(selectedItem.id) ?? null) : null;

  const secretsQuery = useQuery({
    ...appManifestSecretsQueryOptions(selectedItem?.id ?? ''),
    enabled: Boolean(selectedItem?.id && !selectedItem.invalid),
  });

  const openSecretEditor = (sec: AppManifestSecretStatus) => {
    setSecretDeleteName(null);
    const suggested =
      selectedView && !selectedView.invalid
        ? suggestedAllowHostsForSecret(selectedView.def, sec.name)
        : [];
    const initialHosts = sec.allowHosts.length > 0 ? sec.allowHosts : suggested;
    setSecretEdit({
      name: sec.name,
      value: '',
      allowHostsText: initialHosts.join(', '),
      revealed: false,
      error: null,
      busy: false,
    });
  };

  const saveSecret = async () => {
    if (!selectedItem || !secretEdit) return;
    const value = secretEdit.value;
    const allowHosts = secretEdit.allowHostsText
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);

    if (!value) {
      setSecretEdit((prev) => (prev ? { ...prev, error: '请填写凭据值' } : prev));
      return;
    }
    if (allowHosts.length === 0) {
      setSecretEdit((prev) =>
        prev ? { ...prev, error: '请至少填写一个允许发送的主机名（逗号分隔）' } : prev,
      );
      return;
    }
    setSecretEdit((prev) => (prev ? { ...prev, busy: true, error: null } : prev));
    try {
      await putSetting(appSecretKey(selectedItem.id, secretEdit.name), { value, allowHosts });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['appManifestSecrets', selectedItem.id] }),
        queryClient.invalidateQueries({ queryKey: ['settings'] }),
      ]);
      toast.show({ message: '凭据已保存' });
      setSecretEdit(null);
    } catch (err) {
      setSecretEdit((prev) =>
        prev ? { ...prev, busy: false, error: message(err, '凭据保存失败') } : prev,
      );
    }
  };

  const confirmDeleteSecret = async (name: string) => {
    if (!selectedItem) return;
    try {
      await deleteSetting(appSecretKey(selectedItem.id, name));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['appManifestSecrets', selectedItem.id] }),
        queryClient.invalidateQueries({ queryKey: ['settings'] }),
      ]);
      toast.show({ message: '凭据已删除' });
      setSecretDeleteName(null);
    } catch (err) {
      setDrawerError(message(err, '凭据删除失败'));
    }
  };

  const summaryItems = useMemo<KeyValueItem[]>(() => {
    if (!selectedItem) return [];
    const def = selectedView && !selectedView.invalid ? selectedView.def : selectedItem.manifest;
    if (!def) {
      return [
        { key: '应用 ID', value: selectedItem.id, mono: true },
        { key: '状态', value: selectedItem.error ?? '清单格式异常' },
      ];
    }
    const shaParts = [
      `install ${shortSha(def.sha256.install)}`,
      `uninstall ${shortSha(def.sha256.uninstall)}`,
      ...(def.sha256.upgrade ? [`upgrade ${shortSha(def.sha256.upgrade)}`] : []),
    ];
    const unitsText =
      def.units && def.units.length > 0
        ? def.units.map((u) => `${u.name} (${u.scope})`).join('、')
        : '—';
    const endpointsText =
      def.endpoints && def.endpoints.length > 0
        ? def.endpoints
            .map((ep) => `${ep.label} (${ep.protocol}/${ep.publish ?? 'none'})`)
            .join('、')
        : '—';
    const writesText = def.writes.length > 0 ? def.writes.join('、') : '—';
    return [
      { key: '应用 ID', value: selectedItem.id, mono: true },
      { key: '版本', value: def.version, mono: true },
      { key: '默认运行身份', value: runtimeLabel(def.runtime) },
      { key: '系统单元', value: unitsText, wrap: true },
      { key: '发布端点', value: endpointsText, wrap: true },
      { key: '可写路径', value: writesText, mono: true, wrap: true },
      { key: '脚本校验', value: shaParts.join(' · '), mono: true, wrap: true },
    ];
  }, [selectedItem, selectedView]);

  const hookStages = useMemo(() => {
    if (!selectedView || selectedView.invalid || !selectedView.def.hooks) return [];
    const list: Array<{ stage: string; method: string; host: string }> = [];
    const defs = [
      ['preInstall', selectedView.def.hooks.preInstall],
      ['preUpgrade', selectedView.def.hooks.preUpgrade],
      ['preUninstall', selectedView.def.hooks.preUninstall],
    ] as const;
    for (const [stage, step] of defs) {
      if (!step) continue;
      list.push({ stage, method: step.method, host: hookHost(step.url) });
    }
    return list;
  }, [selectedView]);

  const columns: ColumnDef<AppManifest>[] = [
    {
      key: 'name',
      type: 'name',
      width: '24%',
      header: '应用',
      value: (item) => item.manifest?.name ?? item.id,
      dot: (item) => (item.invalid ? 'danger' : item.enabled ? 'ok' : 'neutral'),
      render: (item) => {
        const view = viewsById.get(item.id);
        const displayName = item.manifest?.name ?? item.id;
        return (
          <Row gap={2} align="center" wrap>
            <span>{displayName}</span>
            {view && !view.invalid ? <Badge tone="info" label="v2" /> : null}
            {view?.dynamicScript ? <Badge tone="warn" label="动态脚本" /> : null}
          </Row>
        );
      },
    },
    { key: 'id', type: 'mono', width: '140px', header: 'ID', value: (item) => item.id },
    { key: 'version', type: 'mono', width: '112px', header: '版本', value: (item) => item.manifest?.version ?? '—' },
    {
      key: 'user',
      type: 'text',
      header: '默认运行身份',
      value: (item) =>
        item.invalid || !item.manifest
          ? (item.error ?? '清单格式异常')
          : runtimeLabel(item.manifest.runtime),
    },
    {
      key: 'state',
      type: 'status',
      width: '116px',
      header: '状态',
      value: (item) => (item.invalid ? '格式异常' : item.enabled ? '启用' : '停用'),
      status: (item) => ({
        tone: item.invalid ? 'danger' : item.enabled ? 'ok' : 'neutral',
        label: item.invalid ? '格式异常' : item.enabled ? '启用' : '停用',
      }),
    },
  ];

  return (
    <Stack gap={4}>
      <Banner
        tone="info"
        title="内置只读应用清单"
        description="应用清单随仓库代码适配并在构建期生成 Ed25519 签名，节点执行前强制验签。这里可浏览清单摘要并配置控制面凭据（只写不读）。"
      />
      {query.error ? (
        <Banner
          tone="danger"
          title="加载失败"
          description={toErrorText(query.error, zh.errors.loadFailedFallback)}
          action={<Button label="重试" size="sm" onClick={() => void query.refetch()} />}
        />
      ) : null}

      <Table
        rows={query.isLoading ? undefined : rows}
        columns={columns}
        rowKey={(item) => item.id}
        objectLabel="应用"
        openRowKey={selectedId ?? undefined}
        onRowOpen={openDetail}
        empty={{
          icon: 'box',
          title: '没有可用的内置应用',
          description: '当前控制面构建未包含可用的只读应用清单。',
        }}
      />

      {selectedItem ? (
        <Drawer
          open
          title={selectedItem.manifest?.name ?? selectedItem.id}
          onClose={closeDetail}
          footer={<Button label={zh.common.close ?? '关闭'} onClick={closeDetail} />}
        >
          <Stack gap={4}>
            {drawerError ? <InlineError message={drawerError} /> : null}

            <Card title="清单摘要">
              <KeyValue items={summaryItems} />
            </Card>

            {!selectedItem.invalid ? (
              <>
                <Card title="凭据">
                  {secretsQuery.isLoading ? (
                    <Skeleton height={48} />
                  ) : secretsQuery.error ? (
                    <InlineError message={message(secretsQuery.error, '凭据状态加载失败')} />
                  ) : (secretsQuery.data?.length ?? 0) === 0 ? (
                    <p className="ui-text-caption">未声明应用凭据。</p>
                  ) : (
                    <Stack gap={3}>
                      {secretsQuery.data!.map((sec) => (
                        <Stack key={sec.name} gap={2}>
                          <div className="ui-row-between">
                            <Stack gap={1}>
                              <Row gap={2} align="center" wrap>
                                <span>{sec.label}</span>
                                <span className="ui-text-mono">{sec.name}</span>
                                <Badge
                                  tone={sec.configured ? 'ok' : 'neutral'}
                                  label={sec.configured ? '已配置' : '未配置'}
                                />
                              </Row>
                              {sec.hint ? <span className="ui-text-caption">{sec.hint}</span> : null}
                              <span className="ui-text-caption">
                                允许主机：{sec.allowHosts.join('、') || '—'} · 更新于：
                                {sec.updatedAt ? formatAbsoluteTime(sec.updatedAt) : '—'}
                              </span>
                            </Stack>
                            <Row gap={1}>
                              <Button
                                label={sec.configured ? '替换' : '设置'}
                                size="sm"
                                onClick={() => openSecretEditor(sec)}
                              />
                              {sec.configured ? (
                                <Button
                                  label="删除"
                                  size="sm"
                                  variant="danger-text"
                                  onClick={() => {
                                    setSecretEdit(null);
                                    setSecretDeleteName(sec.name);
                                  }}
                                />
                              ) : null}
                            </Row>
                          </div>

                          {secretEdit?.name === sec.name ? (
                            <Card title={`配置凭据：${sec.name}`}>
                              <Stack gap={2}>
                                <Field id={`secret-val-${sec.name}`} label="凭据值" required>
                                  <Row gap={2} align="center">
                                    <div style={{ flex: 1, minWidth: 0 }}>
                                      <TextInput
                                        id={`secret-val-${sec.name}`}
                                        type={secretEdit.revealed ? 'text' : 'password'}
                                        mono
                                        autoComplete="new-password"
                                        value={secretEdit.value}
                                        onChange={(value) =>
                                          setSecretEdit((prev) =>
                                            prev ? { ...prev, value, error: null } : prev,
                                          )
                                        }
                                      />
                                    </div>
                                    <Button
                                      label={secretEdit.revealed ? '隐藏' : '显示'}
                                      size="sm"
                                      variant="ghost"
                                      onClick={() =>
                                        setSecretEdit((prev) =>
                                          prev ? { ...prev, revealed: !prev.revealed } : prev,
                                        )
                                      }
                                    />
                                  </Row>
                                </Field>
                                <Field
                                  id={`secret-hosts-${sec.name}`}
                                  label="允许主机（逗号分隔）"
                                  help="凭据只允许发往这里列出的 HTTPS 主机"
                                  required
                                >
                                  <TextInput
                                    id={`secret-hosts-${sec.name}`}
                                    mono
                                    value={secretEdit.allowHostsText}
                                    placeholder="api.example.com"
                                    onChange={(allowHostsText) =>
                                      setSecretEdit((prev) =>
                                        prev ? { ...prev, allowHostsText, error: null } : prev,
                                      )
                                    }
                                  />
                                </Field>
                                {secretEdit.error ? <InlineError message={secretEdit.error} /> : null}
                                <Row gap={2}>
                                  <Button
                                    label="保存凭据"
                                    variant="primary"
                                    size="sm"
                                    disabled={secretEdit.busy}
                                    onClick={() => void saveSecret()}
                                  />
                                  <Button
                                    label="取消"
                                    size="sm"
                                    onClick={() => setSecretEdit(null)}
                                  />
                                </Row>
                              </Stack>
                            </Card>
                          ) : null}

                          {secretDeleteName === sec.name ? (
                            <Banner
                              tone="warn"
                              title={`删除凭据 ${sec.name}？`}
                              description="删除后依赖该凭据的控制面步骤将无法执行。"
                              action={
                                <Row gap={2}>
                                  <Button
                                    label="确认删除"
                                    variant="danger"
                                    size="sm"
                                    onClick={() => void confirmDeleteSecret(sec.name)}
                                  />
                                  <Button
                                    label="取消"
                                    size="sm"
                                    onClick={() => setSecretDeleteName(null)}
                                  />
                                </Row>
                              }
                            />
                          ) : null}
                        </Stack>
                      ))}
                    </Stack>
                  )}
                </Card>

                <Card title="控制面步骤">
                  {hookStages.length === 0 ? (
                    <p className="ui-text-caption">未声明控制面步骤。</p>
                  ) : (
                    <Stack gap={1}>
                      {hookStages.map((item) => (
                        <div key={item.stage} className="ui-text-mono">
                          {item.stage} · {item.method} · {item.host}
                        </div>
                      ))}
                    </Stack>
                  )}
                </Card>

                <Card title="外部来源">
                  {!selectedView || selectedView.invalid || !selectedView.def.sources?.length ? (
                    <p className="ui-text-caption">未声明外部来源。</p>
                  ) : (
                    <Stack gap={2}>
                      {selectedView.def.sources.map((src) => (
                        <div key={`${src.host}-${src.purpose}`} className="ui-row-between">
                          <Stack gap={1}>
                            <span className="ui-text-mono">{src.host}</span>
                            <span className="ui-text-caption">{src.purpose}</span>
                          </Stack>
                          <Badge
                            tone={src.pinned ? 'neutral' : 'warn'}
                            label={src.pinned ? '固定' : '动态'}
                          />
                        </div>
                      ))}
                    </Stack>
                  )}
                </Card>
              </>
            ) : null}
          </Stack>
        </Drawer>
      ) : null}
    </Stack>
  );
}
