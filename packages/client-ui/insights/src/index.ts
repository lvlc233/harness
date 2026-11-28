/**
 * 用量视图：token 用量、模型分布与成本概览。
 *
 * @module @new-harness/client-ui-insights
 */

import { lazy } from 'react'

/** 用量视图；按需加载以保留载入占位。 */
export const InsightsView = lazy(() => import('./InsightsView').then((module) => ({ default: module.InsightsView })))

/** 主区域的 insights 行。 */
export const manifest = { id: 'insights', slot: 'stage', title: '用量', component: InsightsView } as const
