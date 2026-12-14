import { createServerFn } from '@tanstack/react-start'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db'
import { MAX_POLL_OPTIONS } from '../lib/polls'
import { hasPermission, requireMe, type Me } from './access'

const id = z.string().min(1).max(100)
const unavailable = 'Avstemningen er ikke tilgjengelig. Oppdater siden og prøv igjen.'

// Gaten står i selve skrivingen. Et samtidig bytte av målgruppe, en låsing
// eller avpublisering gjelder også for en stemmeseddel som allerede er åpnet.
function accessible(me: Me, action: 'vote' | 'manage') {
  const board = hasPermission(me, 'posts.publish')
  const moderator = hasPermission(me, 'forum.moderate')
  const postAccess = action === 'vote' ? sql`p.audience = 'all' or p.author_id = ${me.id}` : sql`p.author_id = ${me.id}`
  const topicAccess = action === 'vote' || moderator ? sql`1` : sql`t.author_id = ${me.id}`
  return sql`(
    exists (select 1 from posts p where p.id = polls.post_id and p.published_at is not null
      and (${board ? sql`1` : postAccess}))
    or exists (select 1 from forum_topics t where t.id = polls.topic_id and t.deleted_at is null
      and t.locked = 0 and ${topicAccess})
  )`
}

/** Tom liste trekker stemmen. Ellers erstattes hele valget atomisk, også ved flervalg. */
export const voteInPoll = createServerFn({ method: 'POST' })
  .validator(z.object({
    id,
    choices: z.array(z.number().int().min(0).max(MAX_POLL_OPTIONS - 1)).max(MAX_POLL_OPTIONS)
      .refine((choices) => new Set(choices).size === choices.length),
  }))
  .handler(async ({ data: { id, choices } }) => {
    const me = await requireMe()
    const open = sql`id = ${id} and closed = 0 and ${accessible(me, 'vote')}`
    const result = await db().run(choices.length
      ? sql`insert into poll_votes (poll_id, user_id, choices)
          select id, ${me.id}, ${JSON.stringify(choices)} from polls
          where ${open} and json_array_length(options) > ${Math.max(...choices)}
            and (multiple = 1 or ${choices.length} = 1)
          on conflict (poll_id, user_id) do update set choices = excluded.choices`
      : sql`delete from poll_votes where user_id = ${me.id} and poll_id in (select id from polls where ${open})`)
    if (!result.meta.changes) throw new Error(unavailable)
  })

export const setPollClosed = createServerFn({ method: 'POST' })
  .validator(z.object({ id, closed: z.boolean() }))
  .handler(async ({ data }) => {
    const me = await requireMe()
    const result = await db().run(sql`update polls set closed = ${data.closed ? 1 : 0}
      where id = ${data.id} and ${accessible(me, 'manage')}`)
    if (!result.meta.changes) throw new Error(unavailable)
  })
