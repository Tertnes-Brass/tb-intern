import { useRef, useState } from 'react'
import { MAX_POLL_OPTION, MAX_POLL_OPTIONS, MAX_POLL_QUESTION, pollInput, pollPrivacyLabel, type PollDraft } from '../../lib/polls'
import { Icon } from '../Icons'
import { Button, Field } from '../ui'
import { ToolButton } from './Composer'

export function AddPollButton({ onAdd, disabled }: { onAdd: (poll: PollDraft) => void; disabled: boolean }) {
  return (
    <ToolButton icon={<Icon name="poll" size={18} />} disabled={disabled}
      onClick={() => onAdd({ question: '', options: ['', ''], multiple: false, showVoters: false })}>
      Avstemning
    </ToolButton>
  )
}

export function PollFields({ poll, onChange, disabled, locked = false }: {
  poll: PollDraft
  onChange: (poll: PollDraft | null) => void
  disabled: boolean
  locked?: boolean
}) {
  const inputs = useRef<Array<HTMLInputElement | null>>([])
  const [removed, setRemoved] = useState<{ index: number; text: string } | null>(null)
  const { options } = poll
  const parsed = pollInput.safeParse(poll)
  const error = !parsed.success && poll.question.trim() && options.every((s) => s.trim()) ? parsed.error.issues[0].message : null
  function addOption() {
    onChange({ ...poll, options: [...options, ''] })
    requestAnimationFrame(() => inputs.current[options.length]?.focus())
  }
  function undoRemove() {
    if (!removed || options.length >= MAX_POLL_OPTIONS) return
    const restored = [...options]
    restored.splice(removed.index, 0, removed.text)
    onChange({ ...poll, options: restored })
    setRemoved(null)
  }
  return (
    <fieldset disabled={disabled || locked} aria-label="Avstemning" className="min-w-0 border-t border-line px-4 py-3 sm:px-5">
      <div className="mb-2 flex items-center justify-between gap-3">
        <h2 className="kicker flex items-center gap-2"><Icon name="poll" size={17} /> Avstemning</h2>
        {!locked && <Button type="button" size="sm" variant="ghost" onClick={() => onChange(null)}>Fjern avstemning</Button>}
      </div>
      <Field label="Spørsmål">
        <input autoFocus={!locked} required className="field-input" maxLength={MAX_POLL_QUESTION}
          placeholder="Hva vil du spørre om?" value={poll.question} onChange={(e) => onChange({ ...poll, question: e.target.value })}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); inputs.current[0]?.focus() } }} />
      </Field>
      <div className="mt-3 space-y-2">
        {options.map((option, i) => (
          <div key={i} className="flex items-center gap-2">
            <span aria-hidden className="w-4 shrink-0 text-center font-mono text-xs text-ink-faint">{i + 1}</span>
            <input ref={(node) => { inputs.current[i] = node }} className="field-input min-w-0" required
              aria-label={`Alternativ ${i + 1}`} placeholder={`Alternativ ${i + 1}`} maxLength={MAX_POLL_OPTION}
              value={option} onChange={(e) => onChange({ ...poll, options: options.map((o, j) => i === j ? e.target.value : o) })}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
                e.preventDefault()
                if (i + 1 < options.length) inputs.current[i + 1]?.focus()
                else if (option.trim() && options.length < MAX_POLL_OPTIONS) addOption()
              }} />
            {!locked && options.length > 2 && (
              <button type="button" aria-label={`Fjern alternativ ${i + 1}`}
                className="grid size-11 shrink-0 cursor-pointer place-items-center rounded-full text-ink-soft hover:bg-paper-sunken hover:text-danger"
                onClick={() => {
                  setRemoved({ index: i, text: option })
                  onChange({ ...poll, options: options.filter((_, j) => i !== j) })
                }}><Icon name="close" size={18} /></button>
            )}
          </div>
        ))}
      </div>
      {error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
      {!locked && <div className="mt-1 flex flex-wrap items-center justify-between">
        {options.length < MAX_POLL_OPTIONS && <Button type="button" size="sm" variant="ghost" onClick={addOption}>+ Legg til alternativ</Button>}
        {removed && options.length < MAX_POLL_OPTIONS && <Button type="button" size="sm" variant="ghost" onClick={undoRemove}>Angre fjerning</Button>}
      </div>}
      <label className="mt-2 flex min-h-11 items-center gap-2 text-sm text-ink">
        <input type="checkbox" checked={poll.multiple} className="size-5 accent-[var(--brass)]"
          onChange={(e) => onChange({ ...poll, multiple: e.target.checked })} />
        Tillat flere valg
      </label>
      <label className="flex min-h-11 items-center gap-2 text-sm text-ink">
        <input type="checkbox" checked={!!poll.showVoters} className="size-5 accent-[var(--brass)]"
          onChange={(e) => onChange({ ...poll, showVoters: e.target.checked })} />
        Vis hvem som har stemt
      </label>
      <p className="text-xs leading-relaxed text-ink-faint">
        {pollPrivacyLabel(!!poll.showVoters)}. {locked ? 'Avstemningen er låst.' : 'Avstemningen låses ved publisering.'}
      </p>
    </fieldset>
  )
}
