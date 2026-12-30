import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { testD1 } from './test-d1'
import type { Me } from './access'

const state = vi.hoisted(() => ({ me: null as Me | null, db: undefined as unknown }))
vi.mock('../db', () => ({ db: () => state.db }))
vi.mock('cloudflare:workers', () => ({ env: { BETTER_AUTH_URL: 'https://intern.example.invalid' } }))
vi.mock('@tanstack/react-start', () => ({ createServerFn: () => ({
  handler: (fn: () => unknown) => fn,
  validator: (schema: { parse: (data: unknown) => unknown }) => ({ handler: (fn: (args: { data: unknown }) => unknown) =>
    async ({ data }: { data: unknown }) => fn({ data: schema.parse(data) }) }),
}) }))
vi.mock('./access', () => {
  const hasPermission = (me: Me, key: string) => me.permissions.includes('*') || me.permissions.includes(key)
  const requireMe = async () => { if (!state.me) throw new Error('Krever innlogging'); return state.me }
  return {
    hasPermission, requireMe,
    requirePermission: async (key: string) => {
      const me = await requireMe()
      if (!hasPermission(me, key)) throw new Error('Ingen tilgang')
      return me
    },
  }
})
vi.mock('./forum-notify', () => ({ notifyForum: vi.fn() }))
vi.mock('./email', () => ({ sendEmail: vi.fn() }))
vi.mock('./push-send', () => ({ sendPushToUsers: vi.fn() }))

import { createPost, deletePost, getPost, listPosts, publishPost, searchPosts, unpublishPost, updatePost } from './posts'
import { createForumTopic, deleteForumText, editForumText, getForumTopic, listForum, replyToForum, searchForum, setForumLock } from './forum'
import { runMobileAction } from './mobile-actions'
import { otherScreen } from './mobile-other-screens'
import { setPollClosed, voteInPoll } from './polls'

const poll = { question: 'Hvilken dag?', options: ['Mandag', 'Tirsdag', 'Onsdag'], multiple: false }
const post = { body: '', poll }
const as = (id: string, ...permissions: string[]) => { state.me = { id, name: id, permissions } as Me }
const wall = async (id: string) => (await getPost({ data: { id } })).poll!
const forum = async (id: string) => (await getForumTopic({ data: { id, page: 0 } })).poll!
const vote = (id: string, ...choices: number[]) => voteInPoll({ data: { id, choices } })
const close = (id: string, closed = true) => setPollClosed({ data: { id, closed } })
const publish = (id: string) => publishPost({ data: { id, sendEmail: false } })
let sqlite: DatabaseSync

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON')
  for (const file of readdirSync('migrations').filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(`migrations/${file}`, 'utf8'))
  }
  sqlite.exec(`INSERT INTO user (id, name, email, created_at, updated_at) VALUES
    ('ola', 'Ola', 'ola@example.invalid', 1, 1),
    ('kari', 'Kari', 'kari@example.invalid', 1, 1),
    ('per', 'Per', 'per@example.invalid', 1, 1);`)
  state.db = testD1(sqlite)
  as('ola')
})
afterEach(() => sqlite.close())

describe('avstemninger', () => {
  it('validerer innhold før skriving og godtar ikke tomme innlegg uten avstemning', async () => {
    for (const options of [['A'], ['A', ' '], ['Øvelse', ' øvelse '], ['A', 'x'.repeat(101)], Array.from({ length: 11 }, (_, i) => String(i))]) {
      await expect(createPost({ data: { body: 'Hei', poll: { ...poll, options } } })).rejects.toThrow()
    }
    await expect(createForumTopic({ data: { ...post, title: 'Tom', poll: { ...poll, question: ' ' } } })).rejects.toThrow()
    await expect(createPost({ data: { body: '' } })).rejects.toThrow()
    expect((await listPosts()).drafts).toHaveLength(0)
  })

  it('lagrer og redigerer utkast, avviser gamle stemmesedler og bevarer ved vanlig tekstendring', async () => {
    const { id } = await createPost({ data: post })
    const old = await wall(id)
    await expect(vote(old.id, 0)).rejects.toThrow()
    await expect(close(old.id)).rejects.toThrow()
    await updatePost({ data: { id, ...post, poll: { ...poll, options: [' Ja ', 'Nei'] } } })
    await publish(id)
    const current = await wall(id)
    expect(current.options).toEqual(['Ja', 'Nei'])
    await expect(vote(old.id, 0)).rejects.toThrow()
    await vote(current.id, 1)
    await updatePost({ data: { id, body: 'Litt mer tekst' } })
    expect(await wall(id)).toMatchObject({ id: current.id, mine: [1], counts: [0, 1] })
    await expect(updatePost({ data: { id, ...post } })).rejects.toThrow()
    await expect(updatePost({ data: { id, body: 'Tekst', poll: null } })).rejects.toThrow()
    as('kari', 'posts.publish')
    await unpublishPost({ data: { id } })
    await expect(vote(current.id, 0)).rejects.toThrow()
    await expect(updatePost({ data: { id, ...post } })).rejects.toThrow('stemmer')
    await publish(id)
    expect(await wall(id)).toMatchObject({ counts: [0, 1], mine: [] })
  })

  it('håndhever målgruppe, moderering, stenging og gjenåpning også for et kjent avstemningsnummer', async () => {
    as('ola', 'posts.publish')
    const { id } = await createPost({ data: { ...post, audience: 'board' } })
    await publish(id)
    const { id: pollId } = await wall(id)
    as('kari', 'forum.moderate')
    await expect(wall(id)).rejects.toThrow()
    expect((await searchPosts({ data: { q: 'tirsdag' } })).results).toEqual([])
    await expect(vote(pollId, 1)).rejects.toThrow('ikke tilgjengelig')
    await expect(close(pollId)).rejects.toThrow()
    as('per', 'posts.publish')
    expect((await searchPosts({ data: { q: 'tirsdag' } })).results[0].id).toBe(id)
    await vote(pollId, 1)
    await close(pollId)
    expect((await listPosts()).posts[0].poll?.closed).toBe(true)
    await expect(vote(pollId)).rejects.toThrow()
    await expect(vote(pollId, 2)).rejects.toThrow()
    await close(pollId, false)
    await vote(pollId)
    expect((await wall(id)).voters).toBe(0)
    state.me = null
    await expect(vote(pollId, 1)).rejects.toThrow('innlogging')
  })

  it('teller personer ved flervalg og deler bare eget valg og samlede tall', async () => {
    const { id } = await createPost({ data: { ...post, poll: { ...poll, multiple: true } } })
    await publish(id)
    const { id: pollId } = await wall(id)
    await vote(pollId, 0, 2)
    await vote(pollId, 0, 2)
    as('kari')
    await vote(pollId, 1, 2)
    await expect(vote(pollId, 1, 1)).rejects.toThrow()
    await expect(vote(pollId, 0, 3)).rejects.toThrow()
    await expect(close(pollId)).rejects.toThrow()
    expect(await wall(id)).toEqual({ ...poll, multiple: true, id: pollId, closed: false, voters: 2, counts: [1, 1, 2], mine: [1, 2], showVoters: false, voterNames: null })
    await vote(pollId, 0)
    as('ola')
    expect(await wall(id)).toMatchObject({ voters: 2, counts: [2, 0, 1], mine: [0, 2] })
    await deletePost({ data: { id } })
    expect(sqlite.prepare('SELECT * FROM poll_votes').all()).toEqual([])
    expect(sqlite.prepare('SELECT * FROM polls').all()).toEqual([])
  })

  it('viser navn per alternativ bare når avstemningen er opprettet med det, også i appen', async () => {
    const { id } = await createPost({ data: { ...post, poll: { ...poll, multiple: true, showVoters: true } } })
    await publish(id)
    const { id: pollId } = await wall(id)
    await vote(pollId, 0, 2)
    as('kari')
    await vote(pollId, 2)
    expect(await wall(id)).toMatchObject({ showVoters: true, voterNames: [['Ola'], [], ['Kari', 'Ola']] })
    const rows = (await otherScreen(['posts', id], state.me!, new URLSearchParams()))!.sections.find((s) => s.id === 'poll')!.rows
    expect(JSON.stringify(rows)).toContain('2 stemmer · Kari, Ola')
    await vote(pollId)
    expect((await wall(id)).voterNames).toEqual([['Ola'], [], ['Ola']])

    const topic = await createForumTopic({ data: { ...post, title: 'Tråd', poll: { ...poll, showVoters: true } } })
    await vote((await forum(topic.id)).id, 1)
    expect((await forum(topic.id)).voterNames).toEqual([[], ['Kari'], []])
  })

  it('lar en installert app opprette utkast og stemme med de samme reglene', async () => {
    const screen = (path: string[]) => otherScreen(path, state.me!, new URLSearchParams())
    const create = (await screen(['posts']))!.actions!.find((a) => a.title === 'Ny avstemning')!
    await runMobileAction(create.operation, { ...create.values, pollQuestion: poll.question, pollOptions: poll.options })
    const { id } = (await listPosts()).drafts[0]
    const controls = async () => (await screen(['posts', id]))!.sections.find((s) => s.id === 'poll')!.rows[0].actions!
    expect(await controls()).toHaveLength(0)
    await publish(id)
    as('kari')
    const [action] = await controls()
    await runMobileAction(action.operation, { ...action.values, choice: '1' })
    expect(await wall(id)).toMatchObject({ mine: [1], voters: 1 })
    expect((await controls()).map((a) => a.title)).toEqual(['Endre stemme', 'Trekk stemmen'])
    await runMobileAction('polls.voteInPoll', { id: (await wall(id)).id, choices: [] })
    expect((await wall(id)).voters).toBe(0)
  })

  it('tillater ett valg i forumet, følger låsing og fjerner stemmene også ved et slettet-merke', async () => {
    const { id } = await createForumTopic({ data: { ...post, title: 'Øvelse' } })
    const { id: pollId } = await forum(id)
    expect((await listForum({ data: { page: 0 } })).topics[0].pollClosed).toBe(false)
    expect((await searchForum({ data: { q: 'tirsdag' } })).topics[0].id).toBe(id)
    await editForumText({ data: { id, kind: 'topic', body: '' } })
    await close(pollId)
    await close(pollId, false)
    as('kari', 'posts.publish')
    await expect(close(pollId)).rejects.toThrow()
    await expect(vote(pollId, 0, 1)).rejects.toThrow()
    await expect(vote(pollId, -1)).rejects.toThrow()
    await vote(pollId, 0)
    await replyToForum({ data: { topicId: id, body: 'Et svar' } })
    as('per', 'forum.moderate')
    await setForumLock({ data: { id, locked: true } })
    await expect(vote(pollId, 2)).rejects.toThrow()
    expect(await forum(id)).toMatchObject({ voters: 1, counts: [1, 0, 0], mine: [] })
    await setForumLock({ data: { id, locked: false } })
    await close(pollId)
    await expect(vote(pollId, 2)).rejects.toThrow()
    await deleteForumText({ data: { id, kind: 'topic' } })
    expect(await forum(id)).toBeNull()
    expect((await searchForum({ data: { q: 'tirsdag' } })).topics).toEqual([])
    expect(sqlite.prepare('SELECT * FROM poll_votes').all()).toEqual([])
  })
})
