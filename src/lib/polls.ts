import { z } from 'zod'

export const MAX_POLL_OPTIONS = 10
export const MAX_POLL_QUESTION = 160
export const MAX_POLL_OPTION = 100

// Lokale utkast kan inneholde tomme felt mens man skriver.
export const pollDraft = z.object({
  question: z.string().max(MAX_POLL_QUESTION),
  options: z.array(z.string().max(MAX_POLL_OPTION)).min(2).max(MAX_POLL_OPTIONS),
  multiple: z.boolean(),
  // Eldre klienter og lokale utkast mangler feltet: da vises aldri navn.
  showVoters: z.boolean().default(false),
})
export type PollDraft = z.infer<typeof pollDraft>

export const pollInput = pollDraft.extend({
  question: z.string().trim().min(1, 'Skriv et spørsmål.').max(MAX_POLL_QUESTION),
  options: z.array(z.string().trim().min(1, 'Fyll ut alle alternativene.').max(MAX_POLL_OPTION))
    .min(2).max(MAX_POLL_OPTIONS)
    .refine((options) => new Set(options.map((s) => s.normalize().toLocaleLowerCase('nb-NO').replace(/\s+/g, ' '))).size === options.length,
      'Alternativene må være forskjellige.'),
})

export type Poll = PollDraft & {
  id: string
  closed: boolean
  voters: number
  counts: number[]
  mine: number[]
  /** Navn per alternativ. Null når avstemningen er uten navn. */
  voterNames: string[][] | null
}

export function pollPrivacyLabel(showVoters: boolean) {
  return showVoters ? 'Alle som ser avstemningen, ser hvem som har stemt hva' : 'Resultatene vises uten navn'
}

export function pollVotersLabel(n: number) {
  return n === 0 ? 'Ingen har stemt ennå' : `${n} har stemt`
}
