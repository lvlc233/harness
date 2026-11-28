import { Check, ChevronRight, HelpCircle } from 'lucide-react'
import type { AskQuestion } from '@new-harness/client-ui-core/types'
import { useUIStore } from '@new-harness/client-ui-core/store'

export function QuestionCard({ question }: { question: AskQuestion }) {
  const answer = useUIStore((state) => state.answerQuestion)
  const pending = question.status === 'pending'

  return (
    <section className="question-card" data-answered={!pending}>
      <header className="question-head">
        <span className="question-icon">
          <HelpCircle size={14} />
        </span>
        <div>
          <div className="question-label">Harness 需要你的决定</div>
          <div className="question-text">{question.question}</div>
        </div>
      </header>
      {question.hint && <p className="question-hint">{question.hint}</p>}
      <div className="question-options">
        {question.options.map((option) => {
          const selected = question.answer?.includes(option.label)
          return (
            <button
              type="button"
              key={option.label}
              className="question-option"
              data-selected={selected || undefined}
              disabled={!pending}
              onClick={() => answer(question.id, [option.label])}
            >
              <span className="question-option-mark">{selected ? <Check size={11} /> : null}</span>
              <span className="question-option-text">
                <b>{option.label}</b>
                {option.description && <span>{option.description}</span>}
              </span>
              {pending && <ChevronRight size={13} className="question-arrow" />}
            </button>
          )
        })}
      </div>
      {pending && (
        <div className="question-options-hint">
          {question.options.length === 0 ? '在下方输入框回答' : '点击一行继续'}
        </div>
      )}
      {!pending && (
        <div className="question-answer mono">已选择 · {question.answer?.join(' / ') || '未选择'}</div>
      )}
    </section>
  )
}
