import { useRouter } from '@tanstack/react-router'
import { useId, useState } from 'react'
import { pollPrivacyLabel, pollVotersLabel, type Poll } from '../lib/polls'
import { setPollClosed, voteInPoll } from '../server/polls'
import type { ActionMenuItem } from './ActionMenu'
import { Icon } from './Icons'
import { toast, toastError } from './toast'
import { Button } from './ui'

/** Bruk innleggets/trådens egen meny. Å avslutte en avstemning låser ikke samtalen. */
export function pollMenuItem(poll: Poll, refresh: () => Promise<unknown>): ActionMenuItem {
  return {
    label: poll.closed ? 'Åpne avstemningen igjen' : 'Avslutt avstemningen',
    hint: poll.closed ? 'Medlemmene kan stemme igjen' : 'Resultatet blir stående',
    icon: 'poll',
    onSelect: async () => {
      try {
        await setPollClosed({ data: { id: poll.id, closed: !poll.closed } })
        await refresh()
        toast(poll.closed ? 'Avstemningen er åpnet igjen' : 'Avstemningen er avsluttet')
      } catch (error) { toastError(error) }
    },
  }
}

export function PollPanel({ poll, title, draft = false, locked = false }: {
  poll: Poll
  title: string | null
  draft?: boolean
  locked?: boolean
}) {
  const router = useRouter()
  const name = useId()
  const [editing, setEditing] = useState<number[] | null>(null)
  const [preview, setPreview] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const voted = poll.mine.length > 0
  const canVote = !poll.closed && !locked && !draft
  const results = !canVote || preview || (voted && !editing)
  const choices = editing ?? poll.mine
  const status = draft ? 'Utkast' : poll.closed ? 'Avsluttet' : locked ? 'Tråden er låst'
    : results ? (voted ? 'Du har stemt' : 'Foreløpig resultat')
    : poll.multiple ? 'Velg ett eller flere' : 'Velg ett alternativ'

  async function save(indices: number[]) {
    if (busy || !canVote) return
    setBusy(true)
    setError('')
    try {
      await voteInPoll({ data: { id: poll.id, choices: indices } })
      await router.invalidate()
      setEditing(null)
      setPreview(false)
      toast(indices.length ? 'Stemmen din er registrert' : 'Stemmen din er trukket')
    } catch {
      setError('Kunne ikke lagre stemmen. Oppdater siden og prøv igjen.')
    } finally { setBusy(false) }
  }

  return (
    <section className="surface-group p-4 sm:p-5" aria-label={`Avstemning: ${poll.question}`}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <p className="kicker flex items-center gap-2"><Icon name="poll" size={17} />Avstemning</p>
        <p className="text-xs font-medium text-ink-soft" aria-live="polite">{status}</p>
      </div>
      {title !== poll.question && <h2 className="display-title mt-2 wrap-anywhere text-xl font-semibold leading-tight text-ink">{poll.question}</h2>}

      {results ? (
        <ul className="mt-4 space-y-3">
          {poll.options.map((option, i) => {
            const mine = poll.mine.includes(i)
            const count = poll.counts[i]
            const percent = poll.voters ? Math.round(100 * count / poll.voters) : 0
            return (
              <li key={i}>
                <div className="mb-1 flex items-baseline justify-between gap-3 text-sm">
                  <span className={`min-w-0 wrap-anywhere ${mine ? 'font-semibold text-brass-strong' : 'text-ink'}`}>
                    {mine && <><Icon name="check" size={16} className="mr-1 inline align-text-bottom" /><span className="sr-only">Ditt valg: </span></>}
                    {option}
                  </span>
                  <span className="tabular shrink-0 text-ink-soft">
                    {count}<span className="sr-only">{count === 1 ? ' stemme' : ' stemmer'}</span>
                    <span className="ml-2 inline-block w-12 text-right font-semibold text-ink">{percent} %</span>
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-paper-sunken" aria-hidden>
                  <div className={`h-full rounded-full motion-safe:transition-[width] ${mine ? 'bg-brass' : 'bg-ink-soft/60'}`} style={{ width: `${percent}%` }} />
                </div>
                {!!poll.voterNames?.[i].length && (
                  <p className="mt-1 wrap-anywhere text-xs leading-relaxed text-ink-soft">
                    <span className="sr-only">Stemt av: </span>{poll.voterNames[i].join(', ')}
                  </p>
                )}
              </li>
            )
          })}
        </ul>
      ) : (
        <fieldset disabled={busy} className="mt-3 min-w-0 space-y-2">
          <legend className="sr-only">{poll.question}</legend>
          {poll.options.map((option, i) => {
            const selected = choices.includes(i)
            return (
              <label key={i} className={`flex min-h-12 cursor-pointer items-center gap-3 rounded-[9px] border px-3 py-2 text-sm text-ink transition-colors hover:border-brass ${selected ? 'border-brass bg-[var(--brass-soft)] font-medium' : 'border-line-strong'}`}>
                <input type={poll.multiple ? 'checkbox' : 'radio'} name={name} value={i} checked={selected}
                  className="size-5 shrink-0 accent-[var(--brass)]"
                  onChange={() => setEditing(!poll.multiple ? [i] : selected ? choices.filter((n) => n !== i) : [...choices, i])} />
                <span className="min-w-0 wrap-anywhere">{option}</span>
              </label>
            )
          })}
        </fieldset>
      )}

      <p className="mt-3 text-xs leading-relaxed text-ink-soft" aria-live="polite">
        {draft && !poll.voters ? `Åpner når innlegget publiseres. ${pollPrivacyLabel(poll.showVoters)}.` : <>
          {pollVotersLabel(poll.voters)} · {pollPrivacyLabel(poll.showVoters)}.
          {results && poll.multiple && ' Ved flervalg kan summen bli over 100 %.'}
        </>}
      </p>
      {canVote && <div className="mt-3 flex flex-wrap items-center gap-2">
        {results ? (
          <Button type="button" size="sm" onClick={() => { if (voted) setEditing(poll.mine); setPreview(false) }}>
            {voted ? 'Endre stemme' : 'Tilbake til avstemningen'}
          </Button>
        ) : (
          <>
            <Button type="button" variant="primary" disabled={!choices.length || busy} loading={busy} onClick={() => void save(choices)}>
              {voted ? 'Lagre stemme' : 'Stem'}
            </Button>
            {voted ? <>
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { setEditing(null); setError('') }}>Avbryt</Button>
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void save([])}>Trekk stemmen</Button>
            </> : <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setPreview(true)}>Vis resultat</Button>}
          </>
        )}
      </div>}
      {error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
    </section>
  )
}
