'use client';

import { SettingsBox, SettingsRow } from '@/components/settings/settings-chrome';
import { SettingsPill } from '@/components/settings/provider-card';
import { syncSummary, type GithubSync } from '@/lib/github-sync-status';

/**
 * Ticket #1477: whether the sync is working, said with facts: the last event, the last sync, the PRs it wrote, and for each repository
 * what state it is in and WHY when it is not fine. The same pill and box as the rest of Settings; the verdict itself comes from the
 * server (`sync.working`), this only draws it.
 */
export function GithubSyncStatus({ sync }: { sync: GithubSync | undefined }) {
  if (!sync || sync.tracked === 0) return null;
  const m = syncSummary(sync);
  return (
    <div data-testid="github-sync-status">
      <SettingsBox title="Sync status" aside={m.headline}>
        <SettingsRow title="Last event received" description="The last webhook GitHub sent for a repository you track.">
          <span className="text-body text-ink-secondary" data-testid="github-last-event">{m.lastEvent}</span>
        </SettingsRow>
        <SettingsRow title="Last sync" description="When a sync last finished, whether or not it went well.">
          <span className="text-body text-ink-secondary" data-testid="github-last-sync">{m.lastSync}</span>
        </SettingsRow>
        <SettingsRow title="Pull requests written" description="By each repository's latest sync.">
          <span className="text-body text-ink-secondary">{m.prsWritten}</span>
        </SettingsRow>
        {m.rows.map((r) => (
          <SettingsRow
            key={r.repo}
            testId="github-sync-repo"
            title={<code className="block font-mono text-meta leading-[1.35]!">{r.repo}</code>}
            description={
              <>
                {r.when} {r.prs}
                {r.why.map((w) => (
                  <span key={w} className="mt-0.5 block" data-testid="github-sync-reason">
                    {w}
                  </span>
                ))}
              </>
            }
          >
            <SettingsPill tone={r.tone}>{r.label}</SettingsPill>
          </SettingsRow>
        ))}
      </SettingsBox>
    </div>
  );
}
