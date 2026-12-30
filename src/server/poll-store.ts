import { eq, sql } from 'drizzle-orm'
import { db, type Db } from '../db'
import { polls, pollVotes, user } from '../db/schema'
import { newId } from '../lib/id'
import type { Poll, PollDraft } from '../lib/polls'

export function insertPoll(d: Db, parent: { postId: string } | { topicId: string }, draft: PollDraft) {
  return d.insert(polls).values({ ...parent, ...draft, id: newId() })
}

/** Bare etter at getPost/getForumTopic har sjekket lesetilgang. Navn sendes bare når avstemningen er opprettet med `showVoters`. */
export async function pollDetail(poll: typeof polls.$inferSelect, meId: string): Promise<Poll> {
  const { id } = poll
  const votes = await db().select({ choices: pollVotes.choices, mine: sql<number>`${pollVotes.userId} = ${meId}` })
    .from(pollVotes).where(eq(pollVotes.pollId, id))
  const named = poll.showVoters
    ? await db().select({ name: user.name, choices: pollVotes.choices })
        .from(pollVotes).innerJoin(user, eq(user.id, pollVotes.userId)).where(eq(pollVotes.pollId, id))
    : null
  named?.sort((a, b) => a.name.localeCompare(b.name, 'nb'))
  const counts = poll.options.map(() => 0)
  for (const { choices } of votes) {
    for (const index of choices) counts[index]++
  }
  return {
    id, question: poll.question, options: poll.options, multiple: poll.multiple, closed: poll.closed,
    showVoters: poll.showVoters,
    voterNames: named && poll.options.map((_, i) => named.filter((v) => v.choices.includes(i)).map((v) => v.name)),
    voters: votes.length, counts, mine: votes.find((v) => v.mine)?.choices ?? [],
  }
}
