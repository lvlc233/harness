import { useState } from 'react'
import { Check, ChevronRight, Circle, Loader2, ListChecks } from 'lucide-react'
import type { Plan } from '@new-harness/client-ui-core/types'

export function PlanCard({ plan, live = false }: { plan: Plan; live?: boolean }) {
  const [open, setOpen] = useState(true)
  const done = plan.steps.filter((step) => step.status === 'done').length
  const active = plan.steps.filter((step) => step.status === 'active').length
  const percent = Math.round((done / Math.max(1, plan.steps.length)) * 100)

  return (
    <section className="plan-card" data-live={live}>
      <button type="button" className="plan-head" onClick={() => setOpen((value) => !value)}>
        <span className="plan-glyph">
          <ListChecks size={13} />
        </span>
        <span className="plan-title">
          <span>执行计划</span>
          <span className="plan-name">{plan.title}</span>
        </span>
        <span className="plan-count mono">
          {done}/{plan.steps.length}
          {plan.stopped && <span className="chip plan-stopped">已停止</span>}
        </span>
        <ChevronRight size={13} className={open ? 'tool-chev open' : 'tool-chev'} />
      </button>
      {open && (
        <ol className="plan-steps">
          {plan.steps.map((step) => (
            <li key={step.id} className="plan-step" data-status={step.status}>
              <span className="step-icon">
                {step.status === 'done' ? (
                  <Check size={12} strokeWidth={2.4} />
                ) : step.status === 'active' ? (
                  <Loader2 size={12} className={live ? 'spin' : ''} />
                ) : (
                  <Circle size={9} />
                )}
              </span>
              <span className="step-text">{step.text}</span>
              {step.status === 'active' && <span className="step-now">进行中</span>}
            </li>
          ))}
        </ol>
      )}
      <div className="plan-progress" aria-hidden="true">
        <i style={{ width: `${percent}%` }} />
        {active > 0 && !plan.stopped && <span className="plan-active-hint">自动推进</span>}
      </div>
    </section>
  )
}
