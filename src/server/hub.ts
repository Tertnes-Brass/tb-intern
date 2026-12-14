import { createServerFn } from '@tanstack/react-start'
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { db } from '../db'
import {
  eventAttendance,
  eventSetlist,
  polls,
  postComments,
  postMentions,
  posts,
  projectWorks,
  projects,
  user,
  works,
} from '../db/schema'
import type { AttendanceStatus } from '../lib/attendance'
import { boardAreaNote } from '../lib/board'
import { type HubArea, type HubCalendar, type HubEvent, type HubPost, type HubProject, areasFor, eventsAfter } from '../lib/hub'
import { calendarWindow } from '../lib/calendar-window'
import { toOsloDate } from '../lib/format'
import { type AgendaEvent, mergeGigEvents } from '../lib/gig-calendar'
import { postPlainText } from '../lib/markdown'
import { type MentionUser, mentionPlainText } from '../lib/mentions'
import { excerpt, postHeading } from '../lib/posts'
import { type Me, hasPermission, requireMe } from './access'
import { loadCalendar } from './calendar-feed'
import { type OpenCallout, dugnadEvents, unansweredCallouts } from './callout-store'
import { myGigEvents, visibleToMember } from './project-crew-store'
import { type UnreadImportantPost, boardCounts, latestUnreadImportant } from './unread'

/**
 * Datagrunnlaget for hub-forsiden `/`. Hub-en er plattformflaten: den viser det
 * neste og veien videre, ikke hvert områdes oversikt i miniatyr
 * (docs/designprinsipper.md §4 og §7 pkt 3). Derfor er payloaden bevisst liten —
 * repertoarlisten bor på `/noter`, hele kalenderen på `/kalender`.
 */

/** Hendelser under hero. Fire er nok til å fylle en skjerm uten å bli en kalender. */
const UPCOMING_EVENTS = 4
/** «Kan du?» som venter på svar fra deg. */
const OPEN_CALLOUTS = 3
/** Prosjekter under hero når kalenderen ikke er tilgjengelig. */
const UPCOMING_PROJECTS = 4
/** Veggen. Tre er nok til å vise at det finnes flere uten å bli en feed. */
const LATEST_POSTS = 3
/** Punkter fra øvingsplanen som vises i hero — resten står på detaljsiden. */
const HERO_PLAN_ITEMS = 3

export type HubPayload = {
  /** De siste publiserte beskjedene brukeren har lov til å se. */
  posts: HubPost[]
  /**
   * Den nyeste «Viktig»-beskjeden brukeren ikke har åpnet. Det eneste som legger
   * seg over «Neste» (docs/designprinsipper.md §7 pkt 3).
   */
  importantUnread: UnreadImportantPost | null
  /**
   * Oppmøte og øvingsplan for hero-hendelsen, så man kan svare rett fra Hjem.
   * `null` når hero ikke er en kalenderhendelse.
   */
  heroEvent: {
    myAttendance: { status: AttendanceStatus; comment: string | null } | null
    plan: string[]
    /** Antall punkter i planen utover dem i `plan`. */
    planMore: number
  } | null
  me: {
    name: string
    roleName: string
    parts: Array<{ id: string; nameNo: string }>
  }
  /** Snarveiene brukeren har tilgang til, utledet av rettighetene (`areasFor`). */
  areas: HubArea[]
  calendar: HubCalendar
  nextProject: HubProject | null
  upcomingProjects: Array<{ id: string; name: string; eventDate: string; venue: string | null }>
  /** Åpne spørsmål jeg ikke har svart på. */
  callouts: OpenCallout[]
}

/** Kalenderfeeden har flere felt enn hub-en viser; send bare det som brukes. */
function toHubEvent(event: AgendaEvent): HubEvent {
  return {
    id: event.id,
    occurrenceKey: event.occurrenceKey,
    title: event.title,
    start: event.start,
    end: event.end,
    allDay: event.allDay,
    location: event.location,
    ...(event.projectId ? { projectId: event.projectId } : {}),
    ...(event.postId ? { postId: event.postId } : {}),
  }
}

type DatedProject = { id: string; name: string; eventDate: string; venue: string | null; description: string | null }

export const getHub = createServerFn().handler(async (): Promise<HubPayload> => {
  const me = await requireMe()
  const d = db()
  const now = Date.now()
  const today = new Date(now).toISOString().slice(0, 10)

  // `posts.publish` gir også innsyn i beskjeder merket for styret. Utkast
  // (published_at IS NULL) kommer aldri på hub-en, uansett rettighet.
  const canSeeBoardPosts = hasPermission(me, 'posts.publish')

  // Kalender, prosjekter og beskjeder er uavhengige kilder — hent dem samtidig.
  const [calendar, gigRows, dugnadRows, callouts, upcomingRows, postRows] = await Promise.all([
    loadCalendar(now),
    myGigEvents(d, me.id, toOsloDate(now), toOsloDate(calendarWindow(now).to)),
    dugnadEvents(d, toOsloDate(now), toOsloDate(calendarWindow(now).to)),
    unansweredCallouts(d, me.id, OPEN_CALLOUTS, now),
    d
      .select({
        id: projects.id,
        name: projects.name,
        eventDate: projects.eventDate,
        venue: projects.venue,
        description: projects.description,
      })
      .from(projects)
      .where(and(eq(projects.isPublished, true), gte(projects.eventDate, today), visibleToMember(d, me.id)))
      .orderBy(asc(projects.eventDate))
      .limit(UPCOMING_PROJECTS + 1),
    d
      .select({
        id: posts.id,
        title: sql<string | null>`coalesce(${posts.title}, ${polls.question})`,
        body: posts.body,
        format: posts.format,
        importance: posts.importance,
        official: posts.official,
        fromArchive: posts.fromArchive,
        authorName: user.name,
        publishedAt: posts.publishedAt,
      })
      .from(posts)
      .leftJoin(user, eq(posts.authorId, user.id))
      .leftJoin(polls, eq(polls.postId, posts.id))
      .where(
        and(
          isNotNull(posts.publishedAt),
          canSeeBoardPosts ? undefined : eq(posts.audience, 'all'),
        ),
      )
      .orderBy(desc(posts.publishedAt))
      .limit(LATEST_POSTS),
  ])

  // Tellerne hentes for de tre innleggene som faktisk vises — ikke for hele veggen.
  const postIds = postRows.map((p) => p.id)
  const [commentRows, mentionRows] = postIds.length
    ? await Promise.all([
        d
          .select({ postId: postComments.postId, n: sql<number>`count(*)` })
          .from(postComments)
          .where(and(inArray(postComments.postId, postIds), isNull(postComments.deletedAt)))
          .groupBy(postComments.postId),
        // Navnene på de omtalte: utdraget skal vise «@Ola», aldri «@[u:kd9…]».
        d
          .select({ postId: postMentions.postId, id: user.id, name: user.name })
          .from(postMentions)
          .innerJoin(user, eq(postMentions.userId, user.id))
          .where(inArray(postMentions.postId, postIds)),
      ])
    : [[], []]
  const commentCounts = new Map(commentRows.map((r) => [r.postId, r.n]))
  const mentionsByPost = new Map<string, MentionUser[]>()
  for (const r of mentionRows) {
    mentionsByPost.set(r.postId, [...(mentionsByPost.get(r.postId) ?? []), { id: r.id, name: r.name }])
  }

  // `gte` utelukker allerede NULL-datoer i SQL; filteret gjør det sant for typen òg.
  const upcoming = upcomingRows.filter((p): p is DatedProject => p.eventDate !== null)
  const next = upcoming[0] ?? null

  const workCount = next
    ? await d
        .select({ n: sql<number>`count(*)` })
        .from(projectWorks)
        .where(eq(projectWorks.projectId, next.id))
        .then((rows) => rows[0]?.n ?? 0)
    : 0

  const nextEvent = calendar.next ? toHubEvent(calendar.next) : null
  const events = calendar.events.map(toHubEvent)
  const heroIsEvent = calendar.configured && !calendar.error && nextEvent !== null
  const [importantUnread, heroEvent] = await Promise.all([
    latestUnreadImportant(me),
    heroIsEvent ? heroEventDetails(me, nextEvent.occurrenceKey) : Promise.resolve(null),
  ])

  // Tallene på Styre-kortet hentes bare når rettigheten finnes — et vanlig
  // medlem skal ikke koste en spørring for et område det ikke ser.
  const areas = areasFor(me.permissions, { leadsPartIds: me.leadsPartIds })
  const withBoardNote = hasPermission(me, 'board.manage')
    ? await boardCounts(today).then((counts) =>
        areas.map((area) => (area.to === '/styre' ? { ...area, note: boardAreaNote(counts) ?? undefined } : area)),
      )
    : areas

  return {
    posts: postRows.map((p) => {
      // Markdown strippes til ren tekst før utdraget — hub-en skal aldri vise
      // «#» eller «**» (samme regel som feeden i src/server/posts.ts).
      const plain = mentionPlainText(postPlainText(p.body, p.format), mentionsByPost.get(p.id) ?? [])
      return {
        id: p.id,
        heading: postHeading({ title: p.title, body: plain }),
        excerpt: excerpt(plain, 120),
        publishedAt: p.publishedAt!.getTime(),
        important: p.importance === 'important',
        official: p.official,
        fromArchive: p.fromArchive,
        authorName: p.authorName ?? (p.fromArchive ? 'Notearkivar' : p.official ? 'Styret' : 'Ukjent'),
        commentCount: commentCounts.get(p.id) ?? 0,
      }
    }),
    importantUnread,
    heroEvent,
    me: {
      name: me.name,
      roleName: me.roleName,
      parts: me.parts.map((p) => ({ id: p.id, nameNo: p.nameNo })),
    },
    areas: withBoardNote,
    calendar: {
      configured: calendar.configured,
      error: calendar.error,
      next: nextEvent,
      // Hero er fortsatt neste hendelse i feeden, med oppmøte. Oppdrag man er
      // med på flettes inn i lista under, også når de kommer før den.
      upcoming: mergeGigEvents(
        eventsAfter(events, nextEvent, UPCOMING_EVENTS),
        [...gigRows, ...dugnadRows].filter((e) => Date.parse(e.end ?? e.start) >= now).map(toHubEvent),
      ).slice(0, UPCOMING_EVENTS),
    },
    nextProject: next ? { ...next, workCount } : null,
    upcomingProjects: upcoming.slice(1, 1 + UPCOMING_PROJECTS),
    callouts,
  }
})

/**
 * Mitt svar og de første punktene i øvingsplanen for hero-hendelsen. To små
 * oppslag på nøkkelen; ingen rad betyr «kommer» (fravær er unntaket) og «ingen plan ennå».
 * Selve skrivingen går gjennom `setMyAttendance` som på detaljsiden.
 */
async function heroEventDetails(me: Me, occurrenceKey: string): Promise<NonNullable<HubPayload['heroEvent']>> {
  const d = db()
  const [attendanceRows, planRows] = await Promise.all([
    d
      .select({ status: eventAttendance.status, comment: eventAttendance.comment })
      .from(eventAttendance)
      .where(and(eq(eventAttendance.occurrenceKey, occurrenceKey), eq(eventAttendance.userId, me.id)))
      .limit(1),
    d
      .select({ customTitle: eventSetlist.customTitle, workTitle: works.title })
      .from(eventSetlist)
      .leftJoin(works, eq(eventSetlist.workId, works.id))
      .where(eq(eventSetlist.occurrenceKey, occurrenceKey))
      .orderBy(asc(eventSetlist.sortOrder)),
  ])
  const titles = planRows.map((r) => r.workTitle ?? r.customTitle ?? 'Uten tittel')
  return {
    myAttendance: attendanceRows[0] ?? null,
    plan: titles.slice(0, HERO_PLAN_ITEMS),
    planMore: Math.max(0, titles.length - HERO_PLAN_ITEMS),
  }
}
