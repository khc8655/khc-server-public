import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRouter, useSearch } from '@tanstack/react-router';
import { ApiError } from '../data/client';
import { login } from '../data/auth';
import { clearPersistedQueryCache } from '../data/queryPersistence';
import { Banner, LoginShell, Stack } from '../ui';
import { safeRedirectTarget } from '../data/session';
import { zh } from '../i18n/zh';
import { LoginForm } from './login/LoginForm';

export default function LoginPage() {
  const router = useRouter();
  const search = useSearch({ strict: false }) as { redirect?: string; expired?: boolean };
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);

  const safeRedirect = safeRedirectTarget(search.redirect) ?? '/';

  const mutation = useMutation({
    mutationFn: login,
    onSuccess: async () => {
      clearPersistedQueryCache();
      await queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
      await router.navigate({ href: safeRedirect });
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : zh.login.failed);
    },
  });

  return (
    <LoginShell brand={zh.app.name} title={zh.login.title} subtitle={zh.login.subtitle}>
      <Stack gap={4}>
        {search.expired ? (
          <Banner tone="warn" title={zh.errors.sessionTitle} description={zh.login.expiredHint} />
        ) : null}
        <LoginForm
          onSubmit={(password, totp) => {
            setError(null);
            mutation.mutate({ password, totp });
          }}
          pending={mutation.isPending}
          error={error}
        />
      </Stack>
    </LoginShell>
  );
}
