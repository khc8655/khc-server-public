/** 设置 → SSH 密钥（P4 / ADR-0024）：支持生成 Ed25519 密钥对、导入公私钥及加密托管私钥。 */
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { GenerateSshKeyResponse, SshKey } from '@khc/contracts';
import {
  createSshKey,
  deleteSshKey,
  fetchSshPrivateKey,
  generateSshKey,
  shortFingerprint,
  sshKeysQueryOptions,
  updateSshKey,
} from '../../data/sshKeys';
import { action, actionLabel, type ActionRef } from '../../registry/actions';
import { ConfirmAction } from '../../patterns';
import { toErrorText } from '../../i18n/errors';
import {
  Banner,
  Button,
  CodeBlock,
  CopyIcon,
  Drawer,
  Field,
  InlineError,
  KeyValue,
  Row,
  Segmented,
  Stack,
  Table,
  TextInput,
  Textarea,
  downloadTextFile,
  useErrorNotice,
  usePreservedValue,
  useToast,
  type ColumnDef,
} from '../../ui';
import { zh, fmt } from '../../i18n/zh';

// 与 Worker 侧同一套 OpenSSH 公钥形态（真正的类型/blob 一致性由服务端复核）。
const PUBLIC_KEY_RE =
  /^(ssh-(ed25519|rsa)|ecdsa-sha2-nistp(256|384|521)|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com) [A-Za-z0-9+/]+={0,2}( .*)?$/;

interface KeyForm {
  mode: 'create' | 'rename';
  createKind: 'generate' | 'import';
  id?: string;
  name: string;
  publicKey: string;
  privateKey: string;
  generated: GenerateSshKeyResponse | null;
  error: string | null;
  busy: boolean;
}

interface FormFieldErrors {
  name?: string;
  publicKey?: string;
}

function message(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function SshKeys({
  createSignal = 0,
  hideEmptyAction = false,
}: {
  createSignal?: number;
  hideEmptyAction?: boolean;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const errorNotice = useErrorNotice();
  const query = useQuery(sshKeysQueryOptions());
  const [form, setForm] = useState<KeyForm | null>(null);
  const activeForm = usePreservedValue(form);
  const [fieldErrors, setFieldErrors] = useState<FormFieldErrors>({});
  const [deleteTarget, setDeleteTarget] = useState<SshKey | null>(null);

  const keys = query.data ?? [];

  const openCreate = () => {
    setFieldErrors({});
    setForm({
      mode: 'create',
      createKind: 'generate',
      name: '',
      publicKey: '',
      privateKey: '',
      generated: null,
      error: null,
      busy: false,
    });
  };

  useEffect(() => {
    if (createSignal > 0) openCreate();
    // 只响应页头主操作的信号递增
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createSignal]);

  const openRename = (key: SshKey) => {
    setFieldErrors({});
    setForm({
      mode: 'rename',
      createKind: 'import',
      id: key.id,
      name: key.name,
      publicKey: key.publicKey,
      privateKey: '',
      generated: null,
      error: null,
      busy: false,
    });
  };

  const save = async () => {
    if (!form || form.generated) return;
    const name = form.name.trim();
    if (!name) {
      setFieldErrors({ name: zh.sshKeys.nameRequired });
      return;
    }
    const pub = form.publicKey.trim();
    const priv = form.privateKey.trim();
    if (form.mode === 'create' && form.createKind === 'import') {
      if (!pub && !priv) {
        setFieldErrors({ publicKey: zh.sshKeys.importMissingKey });
        return;
      }
      if (pub && !PUBLIC_KEY_RE.test(pub)) {
        setFieldErrors({ publicKey: zh.sshKeys.invalidPublicKey });
        return;
      }
    }

    setForm((prev) => (prev ? { ...prev, busy: true, error: null } : prev));
    setFieldErrors({});
    try {
      if (form.mode === 'create' && form.createKind === 'generate') {
        const result = await generateSshKey({ name });
        queryClient.setQueryData<SshKey[]>(['sshKeys'], (old) => [...(old ?? []), result.sshKey]);
        toast.show({ message: zh.sshKeys.generatedToast });
        void queryClient.invalidateQueries({ queryKey: ['sshKeys'] });
        setForm((prev) => (prev ? { ...prev, busy: false, error: null, generated: result } : prev));
        return;
      }
      if (form.mode === 'create') {
        const created = await createSshKey({
          name,
          ...(pub ? { publicKey: pub } : {}),
          ...(priv ? { privateKey: priv } : {}),
        });
        // D1 读可能在写入后短暂滞后；先用返回值更新本地缓存，保证列表立即出现。
        queryClient.setQueryData<SshKey[]>(['sshKeys'], (old) => [...(old ?? []), created]);
        toast.show({ message: zh.sshKeys.createdToast });
      } else if (form.id) {
        const updated = await updateSshKey(form.id, { name });
        queryClient.setQueryData<SshKey[]>(['sshKeys'], (old) =>
          (old ?? []).map((item) => (item.id === updated.id ? updated : item)),
        );
        toast.show({ message: zh.sshKeys.updatedToast });
      }
      void queryClient.invalidateQueries({ queryKey: ['sshKeys'] });
      setForm(null);
    } catch (error) {
      setForm((prev) =>
        prev ? { ...prev, busy: false, error: message(error, zh.sshKeys.saveError) } : prev,
      );
    }
  };

  const downloadPrivateKey = async (key: SshKey) => {
    try {
      const material = await fetchSshPrivateKey(key.id);
      downloadTextFile(material.privateKey, material.filename);
      toast.show({ message: fmt(zh.sshKeys.downloadedToast, { filename: material.filename }) });
    } catch (error) {
      errorNotice.showError(error, zh.sshKeys.downloadError);
    }
  };

  const remove = async (key: SshKey) => {
    try {
      await deleteSshKey(key.id);
      queryClient.setQueryData<SshKey[]>(['sshKeys'], (old) =>
        (old ?? []).filter((item) => item.id !== key.id),
      );
      void queryClient.invalidateQueries({ queryKey: ['sshKeys'] });
      toast.show({ message: zh.sshKeys.deletedToast });
      setDeleteTarget(null);
    } catch (error) {
      throw new Error(message(error, zh.sshKeys.saveError));
    }
  };

  const columns: ColumnDef<SshKey>[] = [
    { key: 'name', type: 'name', width: '20%', header: zh.sshKeys.colName, value: (key) => key.name },
    {
      key: 'privateKey',
      type: 'status',
      width: '128px',
      header: zh.sshKeys.colPrivateKey,
      status: (key) =>
        key.hasPrivateKey
          ? { tone: 'ok', label: zh.sshKeys.privateKeyHosted }
          : { tone: 'neutral', label: zh.sshKeys.privateKeyNone },
    },
    {
      key: 'fingerprint',
      type: 'mono',
      width: '220px',
      header: zh.sshKeys.colFingerprint,
      value: (key) => shortFingerprint(key.fingerprint),
      render: (key) => (
        <span className="ui-cell-main">
          <span className="ui-cell-mono mono">{shortFingerprint(key.fingerprint)}</span>
          <span
            className="ui-cell-copy"
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
            }}
          >
            <CopyIcon value={key.fingerprint} />
          </span>
        </span>
      ),
    },
    {
      key: 'comment',
      type: 'text',
      priority: 'low',
      header: zh.sshKeys.colComment,
      value: (key) => key.comment || '—',
    },
    {
      key: 'updatedAt',
      type: 'time',
      width: '120px',
      priority: 'low',
      header: zh.sshKeys.colUpdated,
      value: (key) => key.updatedAt,
    },
    { key: 'actions', type: 'actions', header: '' },
  ];

  const handleRowAction = (ref: ActionRef, key?: SshKey) => {
    if (!key) return;
    if (ref.id === 'sshKey.downloadPrivateKey') void downloadPrivateKey(key);
    if (ref.id === 'sshKey.copyPublicKey') {
      void navigator.clipboard?.writeText(key.publicKey).then(
        () => toast.show({ message: zh.sshKeys.copiedPublicToast }),
        () => undefined,
      );
    }
    if (ref.id === 'sshKey.update') openRename(key);
    if (ref.id === 'sshKey.delete') setDeleteTarget(key);
  };

  return (
    <Stack gap={4}>
      <Banner tone="info" title={zh.sshKeys.noticeTitle} description={zh.sshKeys.noticeDesc} />

      {query.error ? (
        <Banner
          tone="danger"
          title={zh.sshKeys.loadError}
          description={toErrorText(query.error, zh.errors.loadHint)}
          action={
            <Button label={zh.common.retry} size="sm" onClick={() => void query.refetch()} />
          }
        />
      ) : null}

      <Table
        rows={query.isLoading ? undefined : keys}
        columns={columns}
        rowKey={(key) => key.id}
        objectLabel={zh.sshKeys.objectLabel}
        rowActions={() => [
          action('sshKey.downloadPrivateKey'),
          action('sshKey.copyPublicKey'),
          action('sshKey.update'),
          action('sshKey.delete'),
        ]}
        rowActionDisabled={(ref, key) =>
          ref.id === 'sshKey.downloadPrivateKey' && !key.hasPrivateKey
            ? zh.sshKeys.privateKeyMissingReason
            : undefined
        }
        onRowAction={handleRowAction}
        onRowOpen={openRename}
        empty={{
          icon: 'key',
          title: zh.sshKeys.emptyTitle,
          description: zh.sshKeys.emptyHint,
          ...(hideEmptyAction
            ? {}
            : {
                action: (
                  <Button
                    label={actionLabel(action('sshKey.create'))}
                    variant="primary"
                    icon="plus"
                    onClick={openCreate}
                  />
                ),
              }),
        }}
      />

      {activeForm ? (
        <Drawer
          open={Boolean(form)}
          title={activeForm.mode === 'create' ? zh.sshKeys.addTitle : zh.sshKeys.renameTitle}
          context={zh.sshKeys.context}
          dirty={Boolean(
            form &&
              !form.generated &&
              (form.name.trim().length > 0 ||
                form.publicKey.trim().length > 0 ||
                form.privateKey.trim().length > 0),
          )}
          onClose={() => setForm(null)}
          footer={
            activeForm.generated ? (
              <Button label={zh.common.finish} variant="primary" onClick={() => setForm(null)} />
            ) : (
              <Row gap={2}>
                <Button label={zh.common.cancel} onClick={() => setForm(null)} />
                <Button
                  label={
                    activeForm.mode === 'create' && activeForm.createKind === 'generate'
                      ? zh.sshKeys.generateSubmit
                      : zh.common.save
                  }
                  variant="primary"
                  loading={activeForm.busy}
                  onClick={() => void save()}
                />
              </Row>
            )
          }
        >
          {activeForm.generated ? (
            <Stack gap={4}>
              <Banner
                tone="ok"
                title={zh.sshKeys.generatedTitle}
                description={zh.sshKeys.generatedDesc}
              />
              <KeyValue
                items={[
                  { key: zh.sshKeys.colName, value: activeForm.generated.sshKey.name },
                  {
                    key: zh.sshKeys.colFingerprint,
                    value: activeForm.generated.sshKey.fingerprint,
                    mono: true,
                    mode: 'middle',
                    copyValue: activeForm.generated.sshKey.fingerprint,
                  },
                ]}
              />
              <Row gap={2}>
                <Button
                  label={fmt(zh.sshKeys.downloadPemLabel, {
                    filename: activeForm.generated.filename,
                  })}
                  variant="primary"
                  icon="download"
                  onClick={() => {
                    if (!activeForm.generated) return;
                    downloadTextFile(
                      activeForm.generated.privateKey,
                      activeForm.generated.filename,
                    );
                    toast.show({
                      message: fmt(zh.sshKeys.downloadedToast, {
                        filename: activeForm.generated.filename,
                      }),
                    });
                  }}
                />
              </Row>
              <CodeBlock
                label={zh.sshKeys.chmodLabel}
                code={`chmod 600 ~/Downloads/${activeForm.generated.filename}`}
              />
              <CodeBlock label={zh.sshKeys.publicKey} code={activeForm.generated.sshKey.publicKey} />
            </Stack>
          ) : (
            <Stack gap={4}>
              {activeForm.mode === 'create' ? (
                <Segmented
                  value={activeForm.createKind}
                  ariaLabel={zh.sshKeys.modeLabel}
                  options={[
                    { value: 'generate', label: zh.sshKeys.modeGenerate },
                    { value: 'import', label: zh.sshKeys.modeImport },
                  ]}
                  onChange={(val) => {
                    setFieldErrors({});
                    setForm((prev) =>
                      prev
                        ? {
                            ...prev,
                            createKind: val === 'import' ? 'import' : 'generate',
                            error: null,
                          }
                        : prev,
                    );
                  }}
                />
              ) : null}

              <Field
                id="ssh-key-name"
                label={zh.sshKeys.name}
                help={zh.sshKeys.nameHelp}
                error={fieldErrors.name}
              >
                <TextInput
                  id="ssh-key-name"
                  value={activeForm.name}
                  onChange={(value) => setForm((prev) => (prev ? { ...prev, name: value } : prev))}
                />
              </Field>

              {activeForm.mode === 'create' && activeForm.createKind === 'import' ? (
                <>
                  <Field
                    id="ssh-key-public"
                    label={zh.sshKeys.publicKey}
                    help={zh.sshKeys.publicKeyImportHelp}
                    error={fieldErrors.publicKey}
                  >
                    <Textarea
                      id="ssh-key-public"
                      value={activeForm.publicKey}
                      mono
                      rows={4}
                      placeholder="ssh-ed25519 AAAA..."
                      onChange={(value) =>
                        setForm((prev) => (prev ? { ...prev, publicKey: value } : prev))
                      }
                    />
                  </Field>
                  <Field
                    id="ssh-key-private"
                    label={zh.sshKeys.privateKey}
                    help={zh.sshKeys.privateKeyHelp}
                  >
                    <Textarea
                      id="ssh-key-private"
                      value={activeForm.privateKey}
                      mono
                      rows={5}
                      placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                      onChange={(value) =>
                        setForm((prev) => (prev ? { ...prev, privateKey: value } : prev))
                      }
                    />
                  </Field>
                </>
              ) : activeForm.mode === 'rename' ? (
                <Field id="ssh-key-public" label={zh.sshKeys.publicKey} help={zh.sshKeys.publicKeyHelp}>
                  <Textarea
                    id="ssh-key-public"
                    value={activeForm.publicKey}
                    mono
                    rows={3}
                    readOnly
                    onChange={() => {}}
                  />
                </Field>
              ) : null}

              {activeForm.error ? <InlineError message={activeForm.error} /> : null}
            </Stack>
          )}
        </Drawer>
      ) : null}

      {deleteTarget ? (
        <ConfirmAction
          open
          action={action('sshKey.delete')}
          title={fmt(zh.sshKeys.deleteTitle, { name: deleteTarget.name })}
          body={zh.sshKeys.deleteBody}
          confirmLabel={zh.sshKeys.deleteConfirm}
          targetName={deleteTarget.name}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={() => remove(deleteTarget)}
        />
      ) : null}
    </Stack>
  );
}
