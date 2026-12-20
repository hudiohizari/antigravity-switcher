import type {
  CloudQuotaBucket,
  CloudQuotaData,
  CloudQuotaGroup,
} from '@/modules/cloud-account/types';

export type QuotaWindow = '5h' | 'weekly';

export interface WeeklyQuotaItem {
  id: string;
  groupName: string;
  groupDescription?: string;
  bucketLabel: string;
  percentage: number;
  resetTime: string;
  bucket: CloudQuotaBucket;
}

export function isWeeklyQuotaBucket(bucket: CloudQuotaBucket): boolean {
  return `${bucket.window} ${bucket.bucket_id}`.toLowerCase().includes('week');
}

/**
 * Google's quota summary fails now and then, and an account that loses its weekly limit
 * looks full. A weekly limit only goes down until it resets, so the last known one stays
 * a safe upper bound. 5h buckets are not kept: the fresh model percentages replace them.
 */
export function keepKnownWeeklyLimits(
  quota: CloudQuotaData,
  previous: CloudQuotaData | undefined,
  nowMs: number,
): CloudQuotaData {
  if (quota.quota_groups) return quota;
  const groups = (previous?.quota_groups ?? [])
    .map((group) => ({
      ...group,
      buckets: group.buckets.filter(
        (bucket) => isWeeklyQuotaBucket(bucket) && Date.parse(bucket.reset_time) > nowMs,
      ),
    }))
    .filter((group) => group.buckets.length > 0);
  return groups.length > 0 ? { ...quota, quota_groups: groups } : quota;
}

export function selectWeeklyQuotaItems(groups: CloudQuotaGroup[] | undefined): WeeklyQuotaItem[] {
  return (groups ?? []).flatMap((group) =>
    group.buckets.filter(isWeeklyQuotaBucket).map((bucket) => ({
      id: `${group.display_name}:${bucket.bucket_id}:${bucket.window}:${bucket.reset_time}`,
      groupName: group.display_name.replace(/\s+models?$/i, '').trim(),
      groupDescription: group.description,
      bucketLabel: bucket.display_name || bucket.window || bucket.bucket_id,
      percentage: Math.round(bucket.remaining_fraction * 100),
      resetTime: bucket.reset_time,
      bucket,
    })),
  );
}
