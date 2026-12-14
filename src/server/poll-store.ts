import { eq, sql } from 'drizzle-orm'
import { db, type Db } from '../db'
import { polls, pollVotes } from '../db/schema'
import { newId } from '../lib/id'
import type { Poll, PollDraft } from '../lib/polls'

export function insertPoll(d: Db, parent: { postId: string } | { topicId: string }, draft: PollDraft) {
  return d.insert(polls).values({ ...parent, ...draft, id: newId() })
}

/** Bare etter at getPost/getForumTopic har sjekket lesetilgang. Ingen velgerliste til klienten. */
export async function pollDetail(poll: typeof polls.$inferSelect, meId: string): Promise<Poll> {
  const { id } = poll
  const votes = await db().select({ choices: pollVotes.choices, mine: sql<number>`${pollVotes.userId} = ${meId}` })
    .from(pollVotes).where(eq(pollVotes.pollId, id))
  const counts = poll.options.map(() => 0)
  for (const { choices } of votes) {
    for (const index of choices) counts[index]++
  }
  return {
    id, question: poll.question, options: poll.options, multiple: poll.multiple, closed: poll.closed,
    voters: votes.length, counts, mine: votes.find((v) => v.mine)?.choices ?? [],
  }
}
