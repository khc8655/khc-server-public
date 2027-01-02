import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useParams, useSearch } from '@tanstack/react-router';
import { hubQueryOptions } from '../../data/queries';
import { SectionNav } from '../../patterns/SectionNav';
import { PageHeader, Stack } from '../../ui';
import { zh } from '../../i18n/zh';
import { ModeCard } from './ModeCard';
import { AgentCard } from './AgentCard';
import { AccessCard } from './AccessCard';
import { ComponentsCard } from './ComponentsCard';
import { useHubChannelsContext } from '../../app/HubChannelsProvider';

type Segment = 'agent' | 'components';

function resolveSettingsSegment(tab?: string): Segment {
  return tab === 'components' ? 'components' : 'agent';
}

/**
 * 节点设置页（ui-redesign T4）：左侧目录分区
 * Agent 与接入（含节点模式）/ 组件。
 */
export default function HubSettingsPage() {
  const { hubId } = useParams({ from: '/hubs/$hubId/settings' });
  const search = useSearch({ strict: false }) as { tab?: string; action?: string };
  const hubQuery = useQuery({ ...hubQueryOptions(hubId), enabled: false });
  const { channels, overviewQuery } = useHubChannelsContext();
  const hubName = hubQuery.data?.name ?? hubId;
  const offline = channels.presence === 'offline';

  const [segment, setSegment] = useState<Segment>(() => resolveSettingsSegment(search.tab));
  useEffect(() => {
    if (search.tab) setSegment(resolveSettingsSegment(search.tab));
    else if (search.action === 'install') setSegment('agent');
  }, [search.action, search.tab]);

  const segmentOptions: ReadonlyArray<{ value: Segment; label: string }> = [
    { value: 'agent', label: zh.nodeSettings.segmentAgent },
    { value: 'components', label: zh.nodeSettings.segmentComponents },
  ];

  return (
    <Stack gap={4}>
      <PageHeader title={zh.nav.hubSettings} titleInNav />

      <SectionNav
        label={zh.nodeSettings.segmentLabel}
        value={segment}
        items={segmentOptions}
        onChange={setSegment}
      >
        {segment === 'agent' ? (
          <>
            {hubQuery.data ? (
              <AccessCard
                hub={hubQuery.data}
                online={channels.presence === 'managed-online'}
                probedIp={overviewQuery.data?.overview.publicIp ?? null}
              />
            ) : null}
            <AgentCard
              hubId={hubId}
              hubName={hubName}
              lastSeenAt={hubQuery.data?.lastSeenAt ?? null}
              offline={offline}
              initialDrawerKind={search.action === 'install' ? 'install' : null}
            />
            <ModeCard
              hubId={hubId}
              hubName={hubName}
              offline={offline}
              onOpenComponents={() => setSegment('components')}
            />
          </>
        ) : null}

        {segment === 'components' ? <ComponentsCard hubId={hubId} offline={offline} /> : null}
      </SectionNav>
    </Stack>
  );
}
