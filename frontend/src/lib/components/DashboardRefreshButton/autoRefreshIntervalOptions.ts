import { humanFriendlyDuration } from 'lib/utils/durations'

export interface AutoRefreshIntervalOption {
    label: string
    value: number
    tooltip?: string
    tag?: string
}

export function autoRefreshIntervalOptions(
    seconds: number[],
    extra?: Pick<AutoRefreshIntervalOption, 'tooltip' | 'tag'>
): AutoRefreshIntervalOption[] {
    return seconds.map((value) => ({ label: humanFriendlyDuration(value), value, ...extra }))
}

export const MIN_AUTO_REFRESH_INTERVAL_SECONDS = 60

const AUTO_REFRESH_INTERVAL_SECONDS = [MIN_AUTO_REFRESH_INTERVAL_SECONDS, 300, 900, 1800, 3600]
if (process.env.NODE_ENV === 'development') {
    AUTO_REFRESH_INTERVAL_SECONDS.unshift(10)
}

export const AUTO_REFRESH_INTERVAL_OPTIONS = autoRefreshIntervalOptions(AUTO_REFRESH_INTERVAL_SECONDS)
