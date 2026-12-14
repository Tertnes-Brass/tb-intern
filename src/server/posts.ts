import { env } from 'cloudflare:workers'
import { createServerFn } from '@tanstack/react-start'
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db'
import {
  memberProfiles,
  notificationLog,
  notificationPreferences,
  postCommentMentions,
  postComments,
  postCallouts,
  polls,
  pollVotes,
  postImages,
  postAttachments,
  postMentions,
  postReads,
  reactions,
  posts,
  projects,
  rolePermissions,
  user,
} from '../db/schema'
import { pollInput, type Poll } from '../lib/polls'
import { insertPoll, pollDetail } from './poll-store'
import { newId } from '../lib/id'
import { postPlainText } from '../lib/markdown'
import { type SearchDoc, type SearchHit, SEARCH_MAX_LENGTH, SEARCH_MIN_LENGTH, searchDocs } from '../lib/post-search'
import { isUnread } from '../lib/unread'
import {
  type MentionCandidate,
  type MentionNotificationChoice,
  type MentionUser,
  mentionPlainText,
  mentionRecipients,
  mentionRejection,
  mentionableForAudience,
  mentionableMembers,
  parseMentions,
  postMentionRecipients,
  rankMentionCandidates,
} from '../lib/mentions'
import {
  type PostAudience,
  type PostFormat,
  type PostImportance,
  type PostNotificationChoice,
  type PostRecipient,
  canDeleteComment,
  canEditPost,
  commentReplyRecipient,
  canReadPost,
  canNotifyPost,
  excerpt,
  postHeading,
  recipientsFor,
  sanitizePostInput,
} from '../lib/posts'
import { toOsloDate } from '../lib/format'
import { MAX_PINNED_POSTS, PIN_DRAFT_MESSAGE, isPinned, pinLimitMessage, pinUntilRejection } from '../lib/pins'
import { type Me, hasPermission, requireMe } from './access'
import { CALLOUT_AUDIENCE_ERROR, CALLOUT_KINDS, CALLOUT_LOCATION_MAX, canCreateCallout } from '../lib/callouts'
import { type CalloutDetail, type CalloutSummary, type PreparedCallout, calloutDetail, calloutSummaries, prepareCallout, upsertCallout } from './callout-store'
import { canAttachImages } from './post-images'
import { claimMessageMedia, deleteMediaFor, mediaFor, releaseMessageMedia } from './message-media'
import { deleteReactionsFor, reactionsFor } from './reaction-store'
import { LIKE_EMOJI, MAX_DISTINCT_REACTIONS, type ReactionSummary, canAddDistinct, likeState } from '../lib/reactions'
import { EMPTY_MESSAGE, MAX_MEDIA_PER_ITEM, type MessageMediaItem, hasMessageContent, mediaLabel } from '../lib/message-media'
import { mentionEmail, postEmail, postMentionEmail, sendEmail } from './email'
import { PUSH_TTL, commentReplyPushMessage, commentUrl, mentionPushMessage, postPushMessage } from '../lib/push'
import { replyPlacement } from '../lib/threads'
import { sendPushToUsers, unreadCountsFor } from './push-send'

/**
 * Beskjeder (#28) — veggen. Alle innloggede kan skrive, kommentere og like;
 * `posts.publish` gir «Fra styret», «Viktig», styre-målgruppen, e-postvarsling
 * og moderasjon av andres innlegg.
 *
 * Lesing krever `requireMe()`. Utkast og `audience: 'board'` filtreres ALLTID
 * her på serveren — UI-et er kosmetikk (docs/designprinsipper.md §4). Samme
 * regel gjentas i bilderuten `/api/post-images/$imageId`, som er den eneste
 * veien til bytene (docs/tilgangsstyring.md).
 */

const PUBLISH_PERMISSION = 'posts.publish'

/**
 * ÉN feilmelding for alle avslag på en omtale — «finnes ikke», «er deaktivert»
 * og «kan ikke lese dette innlegget» skal ikke kunne skilles fra hverandre.
 * Ellers ville et rått kall med gjettede id-er blitt et oppslagsverk over
 * skjulte medlemmer. Samme tekst i kommentarer og innlegg.
 */
const MENTION_DENIED = 'Du kan bare omtale aktive medlemmer som har tilgang til innlegget'

/** Cloudflare Email Sending tar imot én melding om gangen; ~40 medlemmer i puljer på fem. */
const EMAIL_BATCH = 5
/** Loggrader skrives i litt større puljer — samme D1, men ingen nettverkskall. */
const LOG_BATCH = 20
/** Miniatyrer i feeden. Resten telles som «+N». */
const FEED_IMAGES = 3

const idInput = z.object({ id: z.string().min(1) })

/** «Kan du?» på innlegget. `undefined` lar det stå, `null` tar det bort. */
const calloutInput = z.object({
  kind: z.enum(CALLOUT_KINDS),
  projectId: z.string().min(1).max(100).nullish(),
  eventDate: z.string().max(10).nullish(),
  startTime: z.string().max(5).nullish(),
  location: z.string().max(CALLOUT_LOCATION_MAX).nullish(),
  respondBy: z.string().max(10).nullish(),
  needed: z.union([z.number(), z.string().max(4)]).nullish(),
})

const postInput = z.object({
  title: z.string().trim().max(160, 'Tittelen er for lang').nullish(),
  body: z.string().trim().max(20_000, 'Teksten er for lang'),
  // #79: hvordan teksten skal tolkes. Standarden er formatet alle innlegg hadde
  // før, slik at et gammelt klientkall uten feltet oppfører seg som i dag.
  format: z.enum(['plain_text', 'markdown']).default('plain_text'),
  audience: z.enum(['all', 'board']).default('all'),
  importance: z.enum(['normal', 'important']).default('normal'),
  official: z.boolean().default(false),
  fromArchive: z.boolean().optional(),
  callout: calloutInput.nullish(),
  poll: pollInput.nullish(),
})

export type PostAuthor = { id: string | null; name: string }

export type PostImage = {
  id: string
  fileName: string
  width: number | null
  height: number | null
}

export type PostListItem = {
  id: string
  /** Tittel når den finnes, ellers første linje av teksten (uten markdown-støy). */
  heading: string
  title: string | null
  /** Alltid ren tekst — markdown strippes før utdraget lages. */
  excerpt: string
  format: PostFormat
  audience: PostAudience
  importance: PostImportance
  fromArchive: boolean
  official: boolean
  /** Festet øverst på veggen akkurat nå (src/lib/pins.ts). Utløpt festing = `false`. */
  pinned: boolean
  /** Når det ble festet — rekkefølgen i «Festet». `null` når `pinned` er `false`. */
  pinnedAt: number | null
  /** Festet til og med denne norske datoen; `null` = til noen løsner det. */
  pinnedUntil: string | null
  author: PostAuthor
  publishedAt: number | null
  createdAt: number
  updatedAt: number
  commentCount: number
  /** 👍 — det mobil-API v1 kaller «likes» (`likeState`). */
  likeCount: number
  likedByMe: boolean
  /** Alle emoji-reaksjonene, i rekkefølgen de først ble brukt. */
  reactions: ReactionSummary[]
  /**
   * Siste kommentar eller publisering (ms) — sorteringen «Siste aktivitet».
   * Et «slettet»-merke teller ikke.
   */
  lastActivityAt: number
  /**
   * Samme regel som tallet på Beskjeder-fanen (`isUnread` i src/lib/unread.ts),
   * så kortene som er merket «Ulest» alltid er de fanetallet teller.
   */
  unread: boolean
  /** De første bildene, til miniatyrrutenettet. */
  images: PostImage[]
  imageCount: number
  canEdit: boolean
  /**
   * Dagens navn på de omtalte i teksten, slått opp server-side. Utdraget over
   * har allerede fått navnene inn; denne lista er for rendringen av `body` på
   * detaljsiden (og for redigeringsskjemaet, som må vise `@Navn`).
   */
  mentions: MentionUser[]
  /** «Kan du?» på innlegget, med det akkurat denne leseren får se. */
  callout: CalloutSummary | null
  poll: Pick<Poll, 'question' | 'closed'> | null
}

export type PostComment = {
  id: string
  /** Rå tekst med omtale-markører (`@[u:…]`). Rendres av `renderCommentHtml`. */
  body: string
  author: PostAuthor
  createdAt: number
  canDelete: boolean
  /** Toppkommentaren svaret står under (svar på svar, `src/lib/threads.ts`); null = selv en toppkommentar. */
  parentId: string | null
  /** Kommentaren det konkret svarer på: `parentId`, eller et annet svar i samme tråd. */
  replyToId: string | null
  /**
   * Slettet, men står igjen som merke fordi noen har svart på den. Teksten og
   * forfatteren er fjernet i databasen, ikke bare skjult her.
   */
  deleted: boolean
  /**
   * Dagens navn på de omtalte, slått opp server-side (#83). En markør uten
   * treff her er en slettet bruker og vises som «Ukjent medlem» — aldri som et
   * gammelt navn og aldri som markørtekst.
   */
  mentions: MentionUser[]
  /** Bildene og GIF-ene i kommentaren (tom for et «slettet»-merke). */
  media: MessageMediaItem[]
  /** Emoji-reaksjonene (tom for et «slettet»-merke). */
  reactions: ReactionSummary[]
}

export type { CalloutDetail, CalloutSummary }

export type PostDetail = Omit<PostListItem, 'images'> & { body: string; images: PostImage[] }

/** Hvem som faktisk har fått e-post om en beskjed — grunnlaget for «Send på nytt». */
export type PostDelivery = { sent: number; logged: number; failed: number; pending: number }

/** Resultatet av én sendingsrunde. `skipped` = mottakere som allerede stod i loggen. */
export type PostNotifyResult = { sent: number; logged: number; failed: number; skipped: number }

/** Forfatteren kan være slettet. «Fra styret» står da for korpset, ellers er den ukjent. */
const OFFICIAL_AUTHOR = 'Styret'
const UNKNOWN_AUTHOR = 'Ukjent'

type Row = {
  id: string
  poll: typeof polls.$inferSelect | null
  title: string | null
  body: string
  format: PostFormat
  audience: PostAudience
  importance: PostImportance
  fromArchive: boolean
  official: boolean
  pinnedAt: Date | null
  pinnedUntil: string | null
  authorId: string | null
  authorName: string | null
  publishedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

function rowHeading(row: Row, plain: string, limit?: number) {
  return postHeading({ title: row.title ?? row.poll?.question ?? null, body: plain }, limit)
}

function selectPosts() {
  return db()
    .select({
      id: posts.id,
      poll: polls,
      title: posts.title,
      body: posts.body,
      format: posts.format,
      audience: posts.audience,
      importance: posts.importance,
      official: posts.official,
      fromArchive: posts.fromArchive,
      pinnedAt: posts.pinnedAt,
      pinnedUntil: posts.pinnedUntil,
      authorId: posts.authorId,
      authorName: user.name,
      publishedAt: posts.publishedAt,
      createdAt: posts.createdAt,
      updatedAt: posts.updatedAt,
    })
    .from(posts)
    .leftJoin(user, eq(posts.authorId, user.id))
    .leftJoin(polls, eq(polls.postId, posts.id))
}

/**
 * Ditt eget innlegg er alltid synlig for deg — også som utkast. Uten dette
 * ville et halvferdig innlegg (f.eks. hvis bildeopplastingen feilet) blitt
 * usynlig for den som skrev det, uten vei til å fullføre eller slette det.
 */
function visibleTo(row: Row, canPublish: boolean, me?: Me): boolean {
  if (me && row.authorId !== null && row.authorId === me.id) return true
  return canReadPost({ audience: row.audience, publishedAt: row.publishedAt?.getTime() ?? null }, canPublish)
}

function authorOf(row: { authorId: string | null; authorName: string | null; official: boolean; fromArchive?: boolean }): PostAuthor {
  return { id: row.authorId, name: row.authorName ?? (row.fromArchive ? 'Notearkivar' : row.official ? OFFICIAL_AUTHOR : UNKNOWN_AUTHOR) }
}

/** Leser ett innlegg og avviser det leseren ikke har lov til å se. */
async function readablePost(id: string, canPublish: boolean, me?: Me): Promise<Row> {
  const row = (await selectPosts().where(eq(posts.id, id)).limit(1))[0]
  // Samme feilmelding for «finnes ikke» og «ikke for deg»: et innlegg til
  // styret skal ikke kunne bekreftes ved å prøve en id.
  if (!row || !visibleTo(row, canPublish, me)) throw new Error('Fant ikke beskjeden')
  return row
}

/**
 * D1 tillater maks 100 bundne parametere per spørring, og `inArray` binder
 * hver id for seg. Veggen har hele historikken i én liste, så id-ene deles i
 * biter — ellers ville `listPosts` sluttet å virke ved innlegg nummer 100.
 */
const IN_CHUNK = 90

function chunked<T>(items: T[], size: number = IN_CHUNK): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/** Kjører samme spørring for hver bit av id-ene og slår sammen radene. */
async function perChunk<R>(ids: string[], query: (chunk: string[]) => Promise<R[]>): Promise<R[]> {
  const parts = await Promise.all(chunked(ids).map(query))
  return parts.flat()
}

/** Kommentartall, reaksjoner og bilder for innleggene — noen små spørringer per 90 innlegg. */
async function decorate(
  rows: Row[],
  me: Me,
): Promise<{
  comments: Map<string, number>
  lastComment: Map<string, number>
  reactions: Map<string, ReactionSummary[]>
  images: Map<string, PostImage[]>
  mentions: Map<string, MentionUser[]>
  read: Set<string>
  callouts: Map<string, CalloutSummary>
}> {
  const ids = rows.map((r) => r.id)
  if (ids.length === 0) {
    return {
      comments: new Map(),
      lastComment: new Map(),
      reactions: new Map(),
      images: new Map(),
      mentions: new Map(),
      read: new Set(),
      callouts: new Map(),
    }
  }
  const d = db()
  const [commentRows, reactionRows, imageRows, mentions, readRows, callouts] = await Promise.all([
    perChunk(ids, (chunk) =>
      d
        .select({
          postId: postComments.postId,
          n: sql<number>`count(*)`,
          // Rå millisekunder (kolonnen er timestamp_ms); mapWith ville gjort det til Date.
          last: sql<number>`max(${postComments.createdAt})`,
        })
        .from(postComments)
        // Et «slettet»-merke er ikke en kommentar.
        .where(and(inArray(postComments.postId, chunk), isNull(postComments.deletedAt)))
        .groupBy(postComments.postId),
    ),
    // Deler selv id-ene i biter på 90.
    reactionsFor('post', ids, me.id),
    perChunk(ids, (chunk) =>
      d
        .select({
          id: postImages.id,
          postId: postImages.postId,
          fileName: postImages.fileName,
          width: postImages.width,
          height: postImages.height,
        })
        .from(postImages)
        .where(inArray(postImages.postId, chunk))
        .orderBy(asc(postImages.sortOrder), asc(postImages.createdAt)),
    ),
    postMentionsFor(ids),
    perChunk(ids, (chunk) =>
      d
        .select({ postId: postReads.postId })
        .from(postReads)
        .where(and(eq(postReads.userId, me.id), inArray(postReads.postId, chunk))),
    ),
    calloutSummaries(d, rows.map((r) => ({ id: r.id, authorId: r.authorId })), me),
  ])

  const images = new Map<string, PostImage[]>()
  for (const img of imageRows) {
    const list = images.get(img.postId) ?? []
    list.push({ id: img.id, fileName: img.fileName, width: img.width, height: img.height })
    images.set(img.postId, list)
  }
  return {
    comments: new Map(commentRows.map((r) => [r.postId, r.n])),
    lastComment: new Map(commentRows.map((r) => [r.postId, Number(r.last)])),
    reactions: reactionRows,
    images,
    mentions,
    read: new Set(readRows.map((r) => r.postId)),
    callouts,
  }
}

/** Dagens navn på de omtalte i en håndfull innlegg. Én spørring. */
async function postMentionsFor(postIds: string[]): Promise<Map<string, MentionUser[]>> {
  const out = new Map<string, MentionUser[]>()
  if (postIds.length === 0) return out
  const rows = await perChunk(postIds, (chunk) =>
    db()
      .select({ postId: postMentions.postId, id: user.id, name: user.name })
      .from(postMentions)
      .innerJoin(user, eq(postMentions.userId, user.id))
      .where(inArray(postMentions.postId, chunk)),
  )
  for (const r of rows) {
    const list = out.get(r.postId) ?? []
    list.push({ id: r.id, name: r.name })
    out.set(r.postId, list)
  }
  return out
}

function toListItem(
  row: Row,
  me: Me,
  canPublish: boolean,
  extra: Awaited<ReturnType<typeof decorate>>,
  imageLimit: number,
): PostListItem {
  const all = extra.images.get(row.id) ?? []
  const mentions = extra.mentions.get(row.id) ?? []
  // Overskrift og utdrag lages ALLTID av den rene teksten: feeden, hub-en og
  // e-postemnet skal aldri vise «#» eller «**» — og aldri en omtale-markør.
  // Rekkefølgen er nødvendig: markdown strippes først, så settes navnene inn.
  const plain = mentionPlainText(postPlainText(row.body, row.format), mentions)
  const pinned = isPinned(
    { pinnedAt: row.pinnedAt?.getTime() ?? null, pinnedUntil: row.pinnedUntil, publishedAt: row.publishedAt?.getTime() ?? null },
    toOsloDate(Date.now()),
  )
  return {
    id: row.id,
    heading: rowHeading(row, plain),
    title: row.title,
    excerpt: excerpt(plain),
    format: row.format,
    audience: row.audience,
    importance: row.importance,
    official: row.official,
    fromArchive: row.fromArchive,
    pinned,
    pinnedAt: pinned ? row.pinnedAt!.getTime() : null,
    pinnedUntil: pinned ? row.pinnedUntil : null,
    author: authorOf(row),
    publishedAt: row.publishedAt ? row.publishedAt.getTime() : null,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
    commentCount: extra.comments.get(row.id) ?? 0,
    likeCount: likeState(extra.reactions.get(row.id) ?? []).count,
    likedByMe: likeState(extra.reactions.get(row.id) ?? []).mine,
    reactions: extra.reactions.get(row.id) ?? [],
    lastActivityAt: Math.max(
      row.publishedAt?.getTime() ?? row.createdAt.getTime(),
      extra.lastComment.get(row.id) ?? 0,
    ),
    unread: isUnread(
      {
        publishedAt: row.publishedAt ? row.publishedAt.getTime() : null,
        authorId: row.authorId,
        audience: row.audience,
        read: extra.read.has(row.id),
      },
      { id: me.id, canSeeBoardPosts: canPublish },
      Date.now(),
    ),
    images: all.slice(0, imageLimit),
    imageCount: all.length,
    canEdit: canEditPost(me, row, canPublish),
    mentions,
    callout: extra.callouts.get(row.id) ?? null,
    poll: row.poll && { question: row.poll.question, closed: row.poll.closed },
  }
}

export const listPosts = createServerFn().handler(async () => {
  const me = await requireMe()
  const canPublish = hasPermission(me, PUBLISH_PERMISSION)
  const rows = await selectPosts().orderBy(desc(posts.publishedAt), desc(posts.createdAt))
  const visible = rows.filter((r) => visibleTo(r, canPublish, me))
  const extra = await decorate(visible, me)

  return {
    canPublish,
    // Festing endrer hva alle ser først, og følger derfor moderasjonsretten.
    canPin: canPublish,
    canArchive: hasPermission(me, 'posts.archive'),
    meId: me.id,
    posts: visible
      .filter((r) => r.publishedAt !== null)
      .map((r) => toListItem(r, me, canPublish, extra, FEED_IMAGES)),
    // Utkast: skrivernes egne halvferdige beskjeder, og for et vanlig medlem
    // deres eget innlegg hvis noe stoppet opp underveis. Sist endret først.
    drafts: visible
      .filter((r) => r.publishedAt === null)
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      .map((r) => toListItem(r, me, canPublish, extra, FEED_IMAGES)),
  }
})

/** Et treff i søket: kortet som på veggen, pluss hvorfor det kom med. */
export type PostSearchResult = PostListItem & { hit: SearchHit }

/**
 * Søk i veggen — hele historikken, ikke bare det `listPosts` viser i utdrag:
 * tittel, HELE teksten, avsender og kommentarer. Bare publiserte innlegg den
 * som spør kan lese (samme `visibleTo` som veggen, så et innlegg til styret
 * kan ikke bekreftes ved å søke etter ord i det), og bare kommentarer på dem.
 *
 * Teksten søkes som REN tekst med dagens navn i omtalene — slik den leses,
 * ikke slik den er lagret (`**`, `#` og `@[u:…]` skal hverken treffe eller
 * synes i utdraget). Rangeringen og utdraget er `searchDocs` i
 * src/lib/post-search.ts; sorteringen gjør skjermen, som for veggen.
 */
export const searchPosts = createServerFn()
  .validator(z.object({ q: z.string().trim().min(SEARCH_MIN_LENGTH).max(SEARCH_MAX_LENGTH) }))
  .handler(async ({ data }): Promise<{ query: string; results: PostSearchResult[] }> => {
    const me = await requireMe()
    const canPublish = hasPermission(me, PUBLISH_PERMISSION)
    const d = db()
    const [postRows, commentRows, mentionRows, people] = await Promise.all([
      selectPosts().where(isNotNull(posts.publishedAt)),
      // Alle kommentarene (ingen `inArray` over hele veggen — se IN_CHUNK);
      // de som hører til innlegg leseren ikke ser, sorteres bort under.
      d
        .select({ postId: postComments.postId, body: postComments.body, authorName: user.name })
        .from(postComments)
        .leftJoin(user, eq(postComments.authorId, user.id))
        .where(isNull(postComments.deletedAt))
        .orderBy(asc(postComments.createdAt)),
      d
        .select({ postId: postMentions.postId, id: user.id, name: user.name })
        .from(postMentions)
        .innerJoin(user, eq(postMentions.userId, user.id)),
      // Navnene til omtalene i kommentarene. Brukes bare til å gjøre markører
      // om til «@Navn» i tekst leseren allerede har tilgang til.
      d.select({ id: user.id, name: user.name }).from(user),
    ])

    const rows = postRows.filter((r) => visibleTo(r, canPublish, me))
    const readable = new Set(rows.map((r) => r.id))
    const mentionsByPost = new Map<string, MentionUser[]>()
    for (const m of mentionRows) {
      if (!readable.has(m.postId)) continue
      const list = mentionsByPost.get(m.postId) ?? []
      list.push({ id: m.id, name: m.name })
      mentionsByPost.set(m.postId, list)
    }
    const commentsByPost = new Map<string, SearchDoc['comments']>()
    for (const c of commentRows) {
      if (!readable.has(c.postId)) continue
      const list = commentsByPost.get(c.postId) ?? []
      list.push({ author: c.authorName ?? UNKNOWN_AUTHOR, text: mentionPlainText(c.body, people) })
      commentsByPost.set(c.postId, list)
    }

    const docs: SearchDoc[] = rows.map((r) => {
      const plain = mentionPlainText(postPlainText(r.body, r.format), mentionsByPost.get(r.id) ?? [])
      const author = authorOf(r).name
      return {
        id: r.id,
        title: r.title,
        body: r.poll ? [plain, r.poll.question, ...r.poll.options].join('\n') : plain,
        excerpt: excerpt(plain),
        // Samme avsender som kortet viser (`postSender` i PostCard.tsx).
        sender: r.fromArchive ? 'Notearkivar' : r.official ? OFFICIAL_AUTHOR : author,
        author,
        comments: commentsByPost.get(r.id) ?? [],
        publishedAt: r.publishedAt?.getTime() ?? 0,
      }
    })

    const ranked = searchDocs(docs, data.q)
    const byId = new Map(rows.map((r) => [r.id, r]))
    const matched = ranked.map((hit) => byId.get(hit.id)).filter((r): r is Row => r !== undefined)
    const extra = await decorate(matched, me)
    return {
      query: data.q,
      results: ranked.flatMap((hit) => {
        const row = byId.get(hit.id)
        return row ? [{ ...toListItem(row, me, canPublish, extra, FEED_IMAGES), hit: hit.hit }] : []
      }),
    }
  })

export const getPost = createServerFn()
  .validator(idInput)
  .handler(async ({ data }) => {
    const me = await requireMe()
    const canPublish = hasPermission(me, PUBLISH_PERMISSION)
    const row = await readablePost(data.id, canPublish, me)
    const [extra, commentRows] = await Promise.all([
      decorate([row], me),
      db()
        .select({
          id: postComments.id,
          body: postComments.body,
          authorId: postComments.authorId,
          authorName: user.name,
          parentId: postComments.parentId,
          replyToId: postComments.replyToId,
          deletedAt: postComments.deletedAt,
          createdAt: postComments.createdAt,
        })
        .from(postComments)
        .leftJoin(user, eq(postComments.authorId, user.id))
        .where(eq(postComments.postId, row.id))
        .orderBy(asc(postComments.createdAt), asc(postComments.id)),
    ])

    const item = toListItem(row, me, canPublish, extra, Number.MAX_SAFE_INTEGER)
    const detail: PostDetail = { ...item, body: row.body }
    // Omtalene løses til DAGENS navn her, ikke ved lagring: bytter noen navn,
    // følger omtalen med av seg selv (#83).
    const live = commentRows.filter((c) => !c.deletedAt).map((c) => c.id)
    const [mentionsByComment, mediaByComment, reactionsByComment, callout, poll] = await Promise.all([
      mentionsFor(commentRows.map((c) => c.id)),
      mediaFor('post_comment', live),
      reactionsFor('post_comment', live, me.id),
      item.callout ? calloutDetail(db(), row, me) : Promise.resolve(null),
      row.poll ? pollDetail(row.poll, me.id) : null,
    ])

    return {
      post: detail,
      poll,
      callout,
      canPublish,
      canArchive: hasPermission(me, 'posts.archive'),
      attachments: await db().select({ id: postAttachments.id, fileName: postAttachments.fileName, size: postAttachments.size })
        .from(postAttachments).where(eq(postAttachments.postId, row.id)).orderBy(asc(postAttachments.createdAt), asc(postAttachments.id)),
      meId: me.id,
      comments: commentRows.map(
        (c): PostComment => ({
          id: c.id,
          body: c.body,
          author: { id: c.authorId, name: c.authorName ?? 'Ukjent' },
          createdAt: c.createdAt.getTime(),
          canDelete: !c.deletedAt && canDeleteComment(me, c, canPublish),
          parentId: c.parentId,
          replyToId: c.replyToId,
          deleted: !!c.deletedAt,
          mentions: mentionsByComment.get(c.id) ?? [],
          media: mediaByComment.get(c.id) ?? [],
          reactions: reactionsByComment.get(c.id) ?? [],
        }),
      ),
      // Leveringsstatus er et skriveverktøy; medlemmer skal ikke se hvem som fikk e-post.
      delivery: canNotifyPost(me, row, canPublish, hasPermission(me, 'posts.archive')) && row.publishedAt ? await deliveryFor(row) : null,
    }
  })

/**
 * Lest-kvittering (`post_reads`). Egen POST, ikke en bieffekt av `getPost`:
 * ruteren forhåndslaster detaljsiden ved hover (`defaultPreload: 'intent'`), og
 * en hover er ikke lesing. Detaljsiden kaller denne når den faktisk vises, og
 * mobil-API-et når appen åpner innlegget. Utkast og innlegg leseren ikke får se
 * avvises som i `getPost`.
 */
export const markPostRead = createServerFn({ method: 'POST' })
  .validator(idInput)
  .handler(async ({ data }) => {
    const me = await requireMe()
    const row = await readablePost(data.id, hasPermission(me, PUBLISH_PERMISSION), me)
    if (!row.publishedAt) return { ok: true }
    await db()
      .insert(postReads)
      .values({ postId: row.id, userId: me.id, readAt: new Date() })
      .onConflictDoNothing()
    return { ok: true }
  })

/**
 * Oppretter innlegget som utkast. Klienten laster opp eventuelle bilder mot
 * id-en og kaller `publishPost` etterpå — slik blir et innlegg aldri synlig
 * halvferdig, og bilder blir aldri foreldreløse.
 */
function calloutWrites(postId: string, prepared: PreparedCallout) {
  const d = db()
  return [
    ...(prepared.project ? [d.insert(projects).values(prepared.project)] : []),
    upsertCallout(d, postId, prepared.values),
  ]
}

export const createPost = createServerFn({ method: 'POST' })
  .validator(postInput.refine((d) => !!d.body || !!d.poll, { message: 'Teksten kan ikke være tom', path: ['body'] }))
  .handler(async ({ data }) => {
    const me = await requireMe()
    const canPublish = hasPermission(me, PUBLISH_PERMISSION)
    const safe = sanitizePostInput({ ...data, title: data.title ?? null }, canPublish, hasPermission(me, 'posts.archive'))
    // Omtalene valideres FØR innlegget lagres — mot målgruppen `sanitizePostInput`
    // faktisk endte på, ikke den klienten påstod at den valgte.
    const mentionIds = await checkedPostMentions(safe.body, safe.audience)
    const d = db()
    const prepared = data.callout ? await prepareCallout(d, me, data.callout, null, safe.title) : null
    if (prepared && safe.audience !== 'all') throw new Error(CALLOUT_AUDIENCE_ERROR)
    const ts = new Date()
    const id = newId()
    const insert = d
      .insert(posts)
      .values({
        id,
        title: safe.title,
        body: safe.body,
        format: safe.format,
        audience: safe.audience,
        importance: safe.importance,
        official: safe.official,
        fromArchive: safe.fromArchive ?? false,
        authorId: me.id,
        publishedAt: null,
        createdAt: ts,
        updatedAt: ts,
      })
    // Innlegget, et eventuelt nytt oppdrag og spørsmålet lagres samlet.
    const extras = [
      ...(prepared ? calloutWrites(id, prepared) : []),
      ...(data.poll ? [insertPoll(d, { postId: id }, data.poll)] : []),
    ]
    if (extras.length) await d.batch([insert, ...extras])
    else await insert
    // Utkast varsler aldri: radene får `notified_at = null` og e-posten går
    // først når innlegget publiseres.
    await syncPostMentions(id, mentionIds)
    return { id }
  })

export const updatePost = createServerFn({ method: 'POST' })
  .validator(postInput.extend({ id: z.string().min(1) }))
  .handler(async ({ data }) => {
    const me = await requireMe()
    const canPublish = hasPermission(me, PUBLISH_PERMISSION)
    const existing = (await selectPosts().where(eq(posts.id, data.id)).limit(1))[0]
    if (!existing || !visibleTo(existing, canPublish, me)) throw new Error('Fant ikke beskjeden')
    if (!canEditPost(me, existing, canPublish)) throw new Error('Du kan bare endre dine egne innlegg')

    const safe = sanitizePostInput({ ...data, title: data.title ?? null }, canPublish, hasPermission(me, 'posts.archive'))
    // Målgruppen som faktisk kommer til å gjelde etter lagringen — uten
    // `posts.publish` skrives den ikke, og da er det den gamle som teller.
    // Omtalene valideres på NYTT mot den: flyttes et innlegg til «Bare styret»,
    // kan en omtale av et vanlig medlem ikke bli stående.
    const audience = canPublish ? safe.audience : existing.audience
    const mentionIds = await checkedPostMentions(safe.body, audience)

    const d = db()
    // Manglende felt (bl.a. eldre mobilklienter) skal aldri fjerne en avstemning.
    if (!safe.body && !(data.poll === undefined ? existing.poll : data.poll)) throw new Error('Teksten kan ikke være tom')
    const pollWrites = []
    if (data.poll !== undefined) {
      if (existing.publishedAt) throw new Error('Avstemningen kan bare endres i et utkast.')
      if (existing.poll) {
        const pollId = existing.poll.id
        const [vote] = await d.select({ id: pollVotes.pollId }).from(pollVotes).where(eq(pollVotes.pollId, pollId)).limit(1)
        if (vote) throw new Error('Avstemningen har allerede fått stemmer.')
        // Sjekk på nytt i selve slettingen i tilfelle noen nettopp publiserte.
        pollWrites.push(d.delete(polls).where(and(eq(polls.id, pollId),
          sql`not exists (select 1 from poll_votes where poll_id = ${pollId})`,
          sql`exists (select 1 from posts where id = ${data.id} and published_at is null)`)))
      }
      if (data.poll) pollWrites.push(insertPoll(d, { postId: data.id }, data.poll))
    }
    const currentCallout = (
      await d.select({ kind: postCallouts.kind }).from(postCallouts).where(eq(postCallouts.postId, data.id)).limit(1)
    )[0]
    if (data.callout === null && currentCallout && !canCreateCallout(me.permissions, currentCallout.kind)) {
      throw new Error('Du har ikke tilgang til å fjerne spørsmålet')
    }
    const prepared = data.callout ? await prepareCallout(d, me, data.callout, data.id, safe.title) : null
    const keepsCallout = data.callout === undefined ? !!currentCallout : !!data.callout
    if (keepsCallout && audience !== 'all') throw new Error(CALLOUT_AUDIENCE_ERROR)

    // Arkivaren kan endre egne åpne innlegg. Styremerking og målgruppe beholdes
    // når en eier uten moderasjonsrett retter teksten.
    const canArchiveEdit = hasPermission(me, 'posts.archive') && !existing.official && existing.audience === 'all'
    const write = d
      .update(posts)
      .set(
        canPublish
          ? {
              title: safe.title,
              body: safe.body,
              format: safe.format,
              audience: safe.audience,
              importance: safe.importance,
              official: safe.official,
              fromArchive: safe.official ? false : safe.fromArchive ?? existing.fromArchive,
              updatedAt: new Date(),
            }
          : // Formatet er ikke privilegert, så det følger med også her — ellers
            // ville et markdown-innlegg blitt ren tekst av en skrivefeilretting.
            {
              title: safe.title, body: safe.body, format: safe.format,
              ...(canArchiveEdit ? { fromArchive: safe.fromArchive ?? existing.fromArchive, importance: safe.importance } : {}),
              updatedAt: new Date(),
            },
      )
      .where(eq(posts.id, data.id))
    // Teksten og spørsmålet lagres samlet: et avbrutt kall gir aldri halve endringen.
    const extras = [
      ...pollWrites,
      ...(prepared ? calloutWrites(data.id, prepared) : []),
      ...(data.callout === null && currentCallout ? [d.delete(postCallouts).where(eq(postCallouts.postId, data.id))] : []),
    ]
    if (extras.length) await d.batch([write, ...extras])
    else await write
    await syncPostMentions(data.id, mentionIds)

    // Er innlegget allerede publisert, er en ny omtale i teksten en ny beskjed
    // til den det gjelder. `notified_at` sørger for at bare DE NYE får e-post —
    // de som stod der fra før har allerede fått sin.
    if (existing.publishedAt) {
      const updated: Row = {
        ...existing,
        title: safe.title,
        body: safe.body,
        format: safe.format,
        audience,
        importance: canPublish || canArchiveEdit ? safe.importance : existing.importance,
        official: canPublish ? safe.official : existing.official,
        fromArchive: canPublish || canArchiveEdit
          ? (safe.official ? false : safe.fromArchive ?? existing.fromArchive)
          : existing.fromArchive,
      }
      try {
        await notifyPostMentions(updated, new Set())
      } catch (err) {
        // Teksten er lagret; en feilende e-post skal ikke velte redigeringen.
        console.error('[omtaler] kunne ikke varsle om omtale i innlegg:', err)
      }
    }
    return { ok: true }
  })

/**
 * Publiserer og (valgfritt) varsler. Eieren kan publisere sitt eget innlegg;
 * e-post krever `posts.publish`. Allerede publiserte innlegg beholder sin
 * opprinnelige `publishedAt` — en rettelse skal ikke flytte innlegget til
 * toppen av veggen på nytt.
 */
export const publishPost = createServerFn({ method: 'POST' })
  .validator(z.object({ id: z.string().min(1), sendEmail: z.boolean().default(false) }))
  .handler(async ({ data }): Promise<PostNotifyResult & { ok: true }> => {
    const me = await requireMe()
    const canPublish = hasPermission(me, PUBLISH_PERMISSION)
    const row = (await selectPosts().where(eq(posts.id, data.id)).limit(1))[0]
    if (!row || !visibleTo(row, canPublish, me)) throw new Error('Fant ikke beskjeden')
    if (!canEditPost(me, row, canPublish)) throw new Error('Du kan bare publisere dine egne innlegg')

    if (!row.publishedAt) {
      const now = new Date()
      await db().update(posts).set({ publishedAt: now, updatedAt: now }).where(eq(posts.id, row.id))
      row.publishedAt = now
    }

    // E-post krever moderasjonsrett eller arkivartilgang til eget åpent innlegg.
    const notify = data.sendEmail && canNotifyPost(me, row, canPublish, hasPermission(me, 'posts.archive'))
    const { result, emailed } = notify
      ? await notifyPost(row)
      : { result: { sent: 0, logged: 0, failed: 0, skipped: 0 }, emailed: new Set<string>() }

    // Omtale-e-posten går ETTER beskjed-e-posten, og bare til dem som ikke
    // nettopp fikk hele innlegget i innboksen. Feiler den, står innlegget
    // fortsatt publisert — det er den viktige delen.
    try {
      await notifyPostMentions(row, emailed)
    } catch (err) {
      console.error('[omtaler] kunne ikke varsle om omtale i innlegg:', err)
    }
    return { ok: true, ...result }
  })

export const unpublishPost = createServerFn({ method: 'POST' })
  .validator(idInput)
  .handler(async ({ data }) => {
    const me = await requireMe()
    const canPublish = hasPermission(me, PUBLISH_PERMISSION)
    const row = (await selectPosts().where(eq(posts.id, data.id)).limit(1))[0]
    if (!row || !visibleTo(row, canPublish, me)) throw new Error('Fant ikke beskjeden')
    if (!canEditPost(me, row, canPublish)) throw new Error('Du kan bare endre dine egne innlegg')
    // `notification_log` beholdes med vilje: publiseres innlegget igjen, skal
    // ingen få den samme e-posten to ganger. Festingen går derimot: et utkast
    // kan ikke stå øverst på veggen, og en republisering er et nytt valg.
    await db()
      .update(posts)
      .set({ publishedAt: null, pinnedAt: null, pinnedUntil: null, updatedAt: new Date() })
      .where(eq(posts.id, data.id))
    return { ok: true }
  })

/**
 * Fester et publisert innlegg øverst på veggen, endrer varigheten, eller
 * løsner det (`pinned: false`). Krever `posts.publish` — også for å løsne
 * forfatterens eget innlegg, for festingen er styrets valg, ikke forfatterens.
 *
 * Taket (`MAX_PINNED_POSTS`) sjekkes i SELVE `UPDATE`-en som compare-and-set:
 * to som fester samtidig kan aldri begge komme forbi det. Innlegget selv teller
 * ikke med, så varigheten på et festet innlegg kan alltid endres. `updated_at`
 * røres ikke — festing er ikke en redigering av innholdet.
 */
export const setPostPinned = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      id: z.string().min(1),
      pinned: z.boolean(),
      until: z.string().max(10).nullish(),
    }),
  )
  .handler(async ({ data }) => {
    const me = await requireMe()
    if (!hasPermission(me, PUBLISH_PERMISSION)) throw new Error('Bare styret kan feste innlegg på veggen')
    const row = await readablePost(data.id, true, me)

    if (!data.pinned) {
      await db().update(posts).set({ pinnedAt: null, pinnedUntil: null }).where(eq(posts.id, row.id))
      return { ok: true, pinned: false }
    }

    if (!row.publishedAt) throw new Error(PIN_DRAFT_MESSAGE)
    const today = toOsloDate(Date.now())
    const until = data.until?.trim() ? data.until.trim() : null
    const rejection = pinUntilRejection(until, today)
    if (rejection) throw new Error(rejection)

    // Behold det opprinnelige tidspunktet når bare varigheten endres, så
    // innlegget ikke hopper til toppen av «Festet».
    const wasPinned = isPinned(
      { pinnedAt: row.pinnedAt?.getTime() ?? null, pinnedUntil: row.pinnedUntil, publishedAt: row.publishedAt.getTime() },
      today,
    )
    const pinnedAt = wasPinned ? row.pinnedAt!.getTime() : Date.now()
    const result = await db().run(sql`update posts set pinned_at = ${pinnedAt}, pinned_until = ${until}
      where id = ${row.id} and published_at is not null
        and (select count(*) from posts other
             where other.id <> ${row.id} and other.pinned_at is not null and other.published_at is not null
               and (other.pinned_until is null or other.pinned_until >= ${today})) < ${MAX_PINNED_POSTS}`)
    if (!result.meta.changes) throw new Error(pinLimitMessage())
    return { ok: true, pinned: true }
  })

export const deletePost = createServerFn({ method: 'POST' })
  .validator(idInput)
  .handler(async ({ data }) => {
    const me = await requireMe()
    const canPublish = hasPermission(me, PUBLISH_PERMISSION)
    const row = (await selectPosts().where(eq(posts.id, data.id)).limit(1))[0]
    if (!row || !visibleTo(row, canPublish, me)) throw new Error('Fant ikke beskjeden')
    if (!canEditPost(me, row, canPublish)) throw new Error('Du kan bare slette dine egne innlegg')

    // R2 først: databaseraden er den eneste veien tilbake til nøkkelen, så
    // klarer vi ikke å slette bytene, skal raden bli stående.
    const images = await db().select({ r2Key: postImages.r2Key }).from(postImages).where(eq(postImages.postId, data.id))
    const attachments = await db().select({ r2Key: postAttachments.r2Key }).from(postAttachments).where(eq(postAttachments.postId, data.id))
    await Promise.all([...images, ...attachments].map((file) => env.FILES.delete(file.r2Key)))
    const commentIds = (await db().select({ id: postComments.id }).from(postComments).where(eq(postComments.postId, data.id))).map((c) => c.id)
    await db().delete(posts).where(eq(posts.id, data.id)) // kommentarer/likes/bilder/vedlegg via cascade
    // Bildene og reaksjonene har ingen fremmednøkkel (de kan stå i flere
    // tabeller). Gaten viser dem ikke lenger; feiler slettingen, tar den daglige
    // ryddingen dem.
    await deleteMediaFor('post_comment', commentIds)
    await deleteReactionsFor('post', [data.id])
    await deleteReactionsFor('post_comment', commentIds)
    return { ok: true }
  })

// ---------- Kommentarer ----------

/**
 * Alle medlemmer med det en omtale trenger å vite: navn (til forslagslista og
 * chip-en), aktiv-status, e-post (kun for varslingen, aldri til klienten) og om
 * rollen deres har `posts.publish`. Samme grunnlag brukes til forslagslista og
 * til valideringen, så de to kan ikke komme i utakt.
 */
async function mentionCandidates(): Promise<{
  members: MentionCandidate[]
  prefs: Map<string, MentionNotificationChoice>
}> {
  const d = db()
  const [memberRows, permRows, prefRows] = await Promise.all([
    d
      .select({
        userId: memberProfiles.authUserId,
        name: user.name,
        email: user.email,
        roleId: memberProfiles.roleId,
        isActive: memberProfiles.isActive,
      })
      .from(memberProfiles)
      .innerJoin(user, eq(memberProfiles.authUserId, user.id))
      .orderBy(asc(user.name)),
    d.select({ roleId: rolePermissions.roleId, permission: rolePermissions.permission }).from(rolePermissions),
    d
      .select({ userId: notificationPreferences.userId, mentions: notificationPreferences.mentions })
      .from(notificationPreferences),
  ])

  const publishingRoles = new Set(
    permRows.filter((p) => p.permission === '*' || p.permission === PUBLISH_PERMISSION).map((p) => p.roleId),
  )
  return {
    members: memberRows.map((m) => ({
      userId: m.userId,
      name: m.name,
      email: m.email,
      isActive: m.isActive,
      canPublish: publishingRoles.has(m.roleId),
    })),
    prefs: new Map(prefRows.map((p) => [p.userId, p.mentions])),
  }
}

/** Dagens navn på de omtalte i en håndfull kommentarer. Én spørring. */
async function mentionsFor(commentIds: string[]): Promise<Map<string, MentionUser[]>> {
  const out = new Map<string, MentionUser[]>()
  if (commentIds.length === 0) return out
  const rows = await db()
    .select({ commentId: postCommentMentions.commentId, id: user.id, name: user.name })
    .from(postCommentMentions)
    .innerJoin(user, eq(postCommentMentions.userId, user.id))
    .where(inArray(postCommentMentions.commentId, commentIds))
  for (const r of rows) {
    const list = out.get(r.commentId) ?? []
    list.push({ id: r.id, name: r.name })
    out.set(r.commentId, list)
  }
  return out
}

/** Antall forslag lista viser om gangen. Nok til å velge, kort nok til mobil. */
const MENTION_SUGGESTIONS = 8

/**
 * Forslagslista bak `@` (#83). Gated på `requireMe()` OG på at innlegget faktisk
 * er lesbart for den som spør — deretter filtreres kandidatene med NØYAKTIG
 * samme audience-regel: kun aktive medlemmer som selv kan lese innlegget. På et
 * `audience: 'board'`-innlegg betyr det kun dem med `posts.publish`.
 *
 * Returnerer KUN `{ id, name }`. E-post, telefon, rolle og stemme hører ikke
 * hjemme i en autofullføring, og skal ikke kunne hentes ut gjennom den.
 */
export const searchMentionableMembers = createServerFn({ method: 'POST' })
  .validator(z.object({ postId: z.string().min(1), query: z.string().max(60).default('') }))
  .handler(async ({ data }): Promise<MentionUser[]> => {
    const me = await requireMe()
    const canPublish = hasPermission(me, PUBLISH_PERMISSION)
    const row = await readablePost(data.postId, canPublish, me)
    const { members } = await mentionCandidates()
    const allowed = mentionableMembers(
      { audience: row.audience, publishedAt: row.publishedAt?.getTime() ?? null },
      members,
    )
    return rankMentionCandidates(
      allowed.map((m) => ({ id: m.userId, name: m.name })),
      data.query,
      MENTION_SUGGESTIONS,
    )
  })

/**
 * Forslagslista bak `@` i INNLEGGSSKJEMAET. Et innlegg som ikke er lagret ennå
 * har ingen id å slå opp, så spørsmålet stilles om målgruppen i stedet: hvem vil
 * kunne lese dette når det publiseres?
 *
 * Gated på `requireMe()`, og — like viktig — på hva den som spør faktisk KAN
 * velge: uten `posts.publish` er `audience: 'board'` ikke et gyldig valg
 * (`sanitizePostInput` tvinger det til `all`), så da svarer vi for `all`. Ellers
 * ville et rått kall med `board` gitt et vanlig medlem lista over styret.
 *
 * Returnerer KUN `{ id, name }`, som forslagslista i kommentarene.
 */
export const searchMentionableForAudience = createServerFn({ method: 'POST' })
  .validator(z.object({ audience: z.enum(['all', 'board']).default('all'), query: z.string().max(60).default('') }))
  .handler(async ({ data }): Promise<MentionUser[]> => {
    const me = await requireMe()
    const canPublish = hasPermission(me, PUBLISH_PERMISSION)
    const audience: PostAudience = canPublish ? data.audience : 'all'
    const { members } = await mentionCandidates()
    return rankMentionCandidates(
      mentionableForAudience(audience, members).map((m) => ({ id: m.userId, name: m.name })),
      data.query,
      MENTION_SUGGESTIONS,
    )
  })

export const addComment = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      postId: z.string().min(1),
      // Kan være tom når kommentaren har et bilde eller en GIF (`hasMessageContent`).
      body: z.string().trim().max(4_000, 'Kommentaren er for lang'),
      /** Svar på en annen kommentar. Serveren avgjør hvor svaret står (`replyPlacement`). */
      replyToId: z.string().min(1).max(100).nullish(),
      /** Opplastede bilder (`/api/message-media/upload`) som skal stå i kommentaren. */
      mediaIds: z.array(z.string().min(1).max(100)).max(MAX_MEDIA_PER_ITEM).default([]),
    })
    // Tekst eller bilde — en valideringsfeil (400 i mobil-API-et), ikke en serverfeil.
    .refine((d) => hasMessageContent(d.body, d.mediaIds), { message: EMPTY_MESSAGE, path: ['body'] }),
  )
  .handler(async ({ data }) => {
    const me = await requireMe()
    const canPublish = hasPermission(me, PUBLISH_PERMISSION)
    const row = await readablePost(data.postId, canPublish, me)
    if (!row.publishedAt) throw new Error('Utkast kan ikke kommenteres')

    // Kommentaren det svares på må høre til SAMME innlegg — ellers kunne et rått
    // kall hengt et svar inn under et innlegg man ikke kan lese. Et «slettet»-
    // merke tar ikke imot nye svar; svar heller på et av svarene under det.
    const target = data.replyToId
      ? (
          await db()
            .select({
              id: postComments.id,
              parentId: postComments.parentId,
              authorId: postComments.authorId,
              deletedAt: postComments.deletedAt,
            })
            .from(postComments)
            .where(and(eq(postComments.id, data.replyToId), eq(postComments.postId, row.id)))
            .limit(1)
        )[0]
      : undefined
    if (data.replyToId && (!target || target.deletedAt)) throw new Error('Kommentaren du svarer på er slettet')
    const placement = target ? replyPlacement(target) : { parentId: null, replyToId: null }

    // Omtalene valideres FØR kommentaren lagres. Klienten setter markørene, så
    // de er akkurat like betrodde som alt annet fra en nettleser: ingenting.
    const mentionIds = parseMentions(data.body)
    let recipients: MentionCandidate[] = []
    let mentioned: MentionUser[] = []
    if (mentionIds.length > 0) {
      const { members, prefs } = await mentionCandidates()
      const allowed = new Map(
        mentionableMembers({ audience: row.audience, publishedAt: row.publishedAt.getTime() }, members).map((m) => [
          m.userId,
          m,
        ]),
      )
      // Felles regel og ÉN felles feilmelding — se `MENTION_DENIED`.
      const error = mentionRejection(mentionIds, allowed, MENTION_DENIED)
      if (error) throw new Error(error)
      mentioned = mentionIds.map((id) => ({ id, name: allowed.get(id)!.name }))
      recipients = mentionRecipients(mentionIds, [...allowed.values()], { commenterId: me.id, prefs })
    }

    const ts = new Date()
    const id = newId()
    // Bildene kobles FØR kommentaren skrives (compare-and-set): et dobbelttrykk
    // kan aldri gi to kommentarer med de samme bildene.
    const media = await claimMessageMedia({ ids: data.mediaIds, ownerId: me.id, kind: 'post_comment', targetId: id })
    try {
      await db()
        .insert(postComments)
        .values({ id, postId: row.id, authorId: me.id, body: data.body, ...placement, createdAt: ts, updatedAt: ts })
    } catch (err) {
      await releaseMessageMedia(id)
      throw err
    }
    if (mentionIds.length > 0) {
      // Den spørrbare koblingen. Cascader med kommentaren ved sletting.
      await db()
        .insert(postCommentMentions)
        .values(mentionIds.map((userId) => ({ commentId: id, userId })))
        .onConflictDoNothing()
    }

    // En feilende e-post skal aldri velte kommentaren — den er allerede lagret,
    // og teksten er det viktigste. Loggen er varselet om at noe er galt.
    try {
      await notifyMentions({ post: row, commentId: id, commenterName: me.name, body: data.body, mentioned, recipients })
    } catch (err) {
      console.error('[omtaler] kunne ikke varsle om omtale:', err)
    }
    if (target?.authorId && target.authorId !== me.id) {
      await pushSafely('svar på kommentar', () =>
        notifyCommentReply({ post: row, commentId: id, commenterId: me.id, commenterName: me.name, body: data.body, mediaLabel: mediaLabel(media), repliedTo: target.authorId!, mentionIds, mentioned }),
      )
    }
    // TODO(varsling): svar på eget innlegg bør kunne gi e-post/varsel senere.
    return { id }
  })

/**
 * Én e-post per omtalt person per kommentar. Dedupe og «aldri til deg selv»
 * ligger i `mentionRecipients`; her er det bare selve sendingen. Ingen
 * `notification_log`-rad: en kommentar kan verken redigeres eller sendes på
 * nytt, så markørene skrives én gang og e-posten går én gang.
 */
async function notifyMentions(input: {
  post: Row
  commentId: string
  commenterName: string
  body: string
  /** Alle validerte omtaler — brukes til å skrive navn i stedet for markører. */
  mentioned: MentionUser[]
  recipients: MentionCandidate[]
}): Promise<void> {
  if (input.recipients.length === 0) return
  // URL-en bygges fra BETTER_AUTH_URL, aldri fra request-origin (AGENTS.md).
  const url = `${new URL(env.BETTER_AUTH_URL).origin}${commentUrl(input.post.id, input.commentId)}`
  const mail = mentionEmail({
    commenterName: input.commenterName,
    postHeading: rowHeading(input.post, postPlainText(input.post.body, input.post.format), 160),
    // Utdraget viser navn, ikke markører — ingen skal lese `@[u:kd9…]` i innboksen.
    excerpt: excerpt(mentionPlainText(input.body, input.mentioned)),
    url,
  })
  for (const batch of chunk(input.recipients, EMAIL_BATCH)) {
    await Promise.allSettled(
      batch.map((r) => sendEmail({ to: r.email!, subject: mail.subject, html: mail.html, text: mail.text })),
    )
  }
  await pushSafely('omtale i kommentar', () =>
    sendPushToUsers(
      input.recipients.map((r) => r.userId),
      mentionPushMessage({
        postId: input.post.id,
        commentId: input.commentId,
        authorName: input.commenterName,
        excerpt: mentionPlainText(input.body, input.mentioned),
        where: 'comment',
      }),
      { ttl: PUSH_TTL.mention, urgency: 'high' },
    ),
  )
}

/**
 * Push til den man svarte på («Svar» under en kommentar). Bare push, som i
 * forumet: e-post per svar ville blitt for mye. Regelen — og at en omtale i
 * samme kommentar vinner — er den rene `commentReplyRecipient`.
 */
async function notifyCommentReply(input: {
  post: Row
  commentId: string
  commenterId: string
  commenterName: string
  body: string
  /** «GIF»/«Bilde» — utdraget i varselet når kommentaren bare er et bilde. */
  mediaLabel: string
  repliedTo: string
  mentionIds: string[]
  mentioned: MentionUser[]
}): Promise<void> {
  const { members, prefs } = await mentionCandidates()
  const eligible = new Set(
    mentionableMembers({ audience: input.post.audience, publishedAt: input.post.publishedAt?.getTime() ?? null }, members).map(
      (m) => m.userId,
    ),
  )
  const recipient = commentReplyRecipient({
    commenterId: input.commenterId,
    repliedTo: input.repliedTo,
    mentioned: input.mentionIds,
    eligible,
    pref: (userId) => prefs.get(userId) ?? 'all',
  })
  if (!recipient) return
  await sendPushToUsers(
    [recipient],
    commentReplyPushMessage({
      postId: input.post.id,
      commentId: input.commentId,
      authorName: input.commenterName,
      excerpt: mentionPlainText(input.body, input.mentioned) || input.mediaLabel,
    }),
    { ttl: PUSH_TTL.mention, urgency: 'high' },
  )
}

/** Ingen andre kommentarer peker på denne — verken som tråd eller som svar. */
const unreferenced = (id: string) =>
  sql`not exists (select 1 from post_comments c where c.parent_id = ${id} or c.reply_to_id = ${id})`

/**
 * Sletter en kommentar. Har noen svart på den, blir den et «slettet»-merke:
 * teksten, forfatteren og omtalene fjernes, men raden står, så svarene under
 * beholder sammenhengen. Ellers forsvinner den helt — og et merke som dermed
 * ikke lenger har noen svar å holde sammen, ryddes bort med den.
 *
 * Valget gjøres i ÉN `DELETE … WHERE NOT EXISTS`: kommer et svar inn samtidig,
 * blir kommentaren et merke i stedet for at svaret mister tråden sin.
 */
export const deleteComment = createServerFn({ method: 'POST' })
  .validator(idInput)
  .handler(async ({ data }) => {
    const me = await requireMe()
    const canPublish = hasPermission(me, PUBLISH_PERMISSION)
    const comment = (
      await db()
        .select({
          id: postComments.id,
          postId: postComments.postId,
          authorId: postComments.authorId,
          parentId: postComments.parentId,
          replyToId: postComments.replyToId,
          deletedAt: postComments.deletedAt,
        })
        .from(postComments)
        .where(eq(postComments.id, data.id))
        .limit(1)
    )[0]
    if (!comment || comment.deletedAt) throw new Error('Fant ikke kommentaren')
    // Innlegget må være synlig for deg før du kan gjøre noe med tråden.
    await readablePost(comment.postId, canPublish, me)
    if (!canDeleteComment(me, comment, canPublish)) throw new Error('Du kan bare slette dine egne kommentarer')
    const d = db()
    // Omtalene i `post_comment_mentions` forsvinner med kommentaren (cascade).
    // Brukerne står selvsagt urørt — det er koblingen som slettes, ikke folk.
    const removed = await d.run(sql`delete from post_comments where id = ${comment.id} and ${unreferenced(comment.id)}`)
    if (!removed.meta.changes) {
      const now = new Date()
      await d
        .update(postComments)
        .set({ body: '', authorId: null, deletedAt: now, updatedAt: now })
        .where(eq(postComments.id, comment.id))
      await d.delete(postCommentMentions).where(eq(postCommentMentions.commentId, comment.id))
      // Et «slettet»-merke har verken bilder eller reaksjoner, akkurat som det ikke har tekst.
      await deleteMediaFor('post_comment', [comment.id])
      await deleteReactionsFor('post_comment', [comment.id])
      return { ok: true }
    }
    await deleteMediaFor('post_comment', [comment.id])
    await deleteReactionsFor('post_comment', [comment.id])
    // Rydd merker oppover som nå står uten svar (svar → svaret det svarte på →
    // roten). Et merke kan bli fritt først når et ANNET merke er ryddet, så en
    // id kan dukke opp i køen igjen; løkken ender likevel, for noe legges bare i
    // køen når en rad faktisk ble slettet, og hver rad kan slettes én gang.
    const queue = [comment.replyToId, comment.parentId].filter((id): id is string => !!id)
    while (queue.length) {
      const id = queue.shift()!
      const marker = (
        await d
          .select({ parentId: postComments.parentId, replyToId: postComments.replyToId })
          .from(postComments)
          .where(and(eq(postComments.id, id), sql`${postComments.deletedAt} is not null`))
          .limit(1)
      )[0]
      if (!marker) continue
      const gone = await d.run(sql`delete from post_comments where id = ${id} and deleted_at is not null and ${unreferenced(id)}`)
      if (gone.meta.changes) queue.push(...[marker.parentId, marker.replyToId].filter((x): x is string => !!x))
    }
    return { ok: true }
  })

// ---------- Reaksjoner ----------

/**
 * «👍 Liker» — mobil-API v1 (`POST posts/{id}/like`) og appens «Lik innlegg».
 * Samme som en 👍-reaksjon (`toggleEmojiReaction` i reactions.ts), og svaret har
 * fortsatt v1-formen `{ mine, count }` for 👍.
 */
export const toggleReaction = createServerFn({ method: 'POST' })
  .validator(z.object({ postId: z.string().min(1) }))
  .handler(async ({ data }) => {
    const me = await requireMe()
    const canPublish = hasPermission(me, PUBLISH_PERMISSION)
    const row = await readablePost(data.postId, canPublish, me)
    if (!row.publishedAt) throw new Error('Fant ikke beskjeden')
    const d = db()
    const mine = and(eq(reactions.targetKind, 'post'), eq(reactions.targetId, row.id), eq(reactions.userId, me.id), eq(reactions.emoji, LIKE_EMOJI))
    const removed = await d.delete(reactions).where(mine).returning({ emoji: reactions.emoji })
    if (removed.length === 0) {
      // Samme tak som `toggleEmojiReaction`: 👍 er en emoji som alle andre.
      const existing = await d
        .selectDistinct({ emoji: reactions.emoji })
        .from(reactions)
        .where(and(eq(reactions.targetKind, 'post'), eq(reactions.targetId, row.id)))
      if (!canAddDistinct(existing.map((r) => r.emoji), LIKE_EMOJI)) {
        throw new Error(`Maks ${MAX_DISTINCT_REACTIONS} ulike reaksjoner`)
      }
      await d
        .insert(reactions)
        .values({ targetKind: 'post', targetId: row.id, userId: me.id, emoji: LIKE_EMOJI, createdAt: new Date() })
        .onConflictDoNothing()
    }
    return likeState((await reactionsFor('post', [row.id], me.id)).get(row.id) ?? [])
  })

// ---------- Bilder ----------

export const deletePostImage = createServerFn({ method: 'POST' })
  .validator(idInput)
  .handler(async ({ data }) => {
    const me = await requireMe()
    const image = (
      await db()
        .select({ id: postImages.id, postId: postImages.postId, r2Key: postImages.r2Key })
        .from(postImages)
        .where(eq(postImages.id, data.id))
        .limit(1)
    )[0]
    if (!image) throw new Error('Fant ikke bildet')
    if (!(await canAttachImages(image.postId, me))) throw new Error('Du kan bare endre dine egne innlegg')
    await env.FILES.delete(image.r2Key)
    await db().delete(postImages).where(eq(postImages.id, data.id))
    return { ok: true }
  })

// ---------- E-postvarsling ----------

/**
 * Push er et tillegg til e-posten, med samme mottakere og samme valg. Feiler
 * den, skal verken publiseringen, kommentaren eller e-posten merke det.
 */
async function pushSafely(label: string, send: () => Promise<unknown>): Promise<void> {
  try {
    await send()
  } catch (err) {
    console.error(`[push] ${label}:`, err)
  }
}


/** Idempotent «send på nytt»: går kun til dem som mangler en rad i loggen. */
export const resendPostNotifications = createServerFn({ method: 'POST' })
  .validator(idInput)
  .handler(async ({ data }): Promise<PostNotifyResult & { ok: true }> => {
    const me = await requireMe()
    const row = await readablePost(data.id, hasPermission(me, PUBLISH_PERMISSION), me)
    if (!canNotifyPost(me, row, hasPermission(me, PUBLISH_PERMISSION), hasPermission(me, 'posts.archive'))) throw new Error('Du kan bare varsle om dine egne innlegg')
    if (!row.publishedAt) throw new Error('Beskjeden er ikke publisert ennå')
    return { ok: true, ...(await notifyPost(row)).result }
  })

/**
 * Alle medlemmer med det varslingen trenger å vite: aktiv-status, e-post og om
 * rollen deres har `posts.publish` (avgjør `audience: 'board'`).
 */
async function candidates(): Promise<{ members: PostRecipient[]; prefs: Map<string, PostNotificationChoice> }> {
  const d = db()
  const [memberRows, permRows, prefRows] = await Promise.all([
    d
      .select({
        userId: memberProfiles.authUserId,
        roleId: memberProfiles.roleId,
        isActive: memberProfiles.isActive,
        email: user.email,
      })
      .from(memberProfiles)
      .innerJoin(user, eq(memberProfiles.authUserId, user.id))
      .orderBy(asc(user.name)),
    d.select({ roleId: rolePermissions.roleId, permission: rolePermissions.permission }).from(rolePermissions),
    d
      .select({ userId: notificationPreferences.userId, posts: notificationPreferences.posts })
      .from(notificationPreferences),
  ])

  const publishingRoles = new Set(
    permRows.filter((p) => p.permission === '*' || p.permission === PUBLISH_PERMISSION).map((p) => p.roleId),
  )
  return {
    members: memberRows.map((m) => ({
      userId: m.userId,
      email: m.email,
      isActive: m.isActive,
      canPublish: publishingRoles.has(m.roleId),
    })),
    prefs: new Map(prefRows.map((p) => [p.userId, p.posts])),
  }
}

async function alreadyNotified(postId: string): Promise<Map<string, 'sent' | 'logged' | 'failed'>> {
  const rows = await db()
    .select({ userId: notificationLog.userId, outcome: notificationLog.outcome })
    .from(notificationLog)
    .where(eq(notificationLog.postId, postId))
  return new Map(rows.map((r) => [r.userId, r.outcome]))
}

/** Tellingen skriverne ser på detaljsiden: hvor mange har fått den, og hvor mange gjenstår. */
async function deliveryFor(row: Row): Promise<PostDelivery> {
  const [{ members, prefs }, log] = await Promise.all([candidates(), alreadyNotified(row.id)])
  const recipients = recipientsFor(row, members, prefs)
  const delivery: PostDelivery = { sent: 0, logged: 0, failed: 0, pending: 0 }
  for (const outcome of log.values()) delivery[outcome] += 1
  delivery.pending = recipients.filter((r) => !log.has(r.userId)).length
  return delivery
}

function chunk<T>(list: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

/**
 * Sender e-post om innlegget til dem som skal ha det og ikke allerede har fått
 * det. Én mottaker som feiler stopper ikke resten: `sendEmail` degraderer selv,
 * og hver mottaker får uansett en rad i `notification_log` med sitt utfall —
 * det er den raden som gjør «send på nytt» idempotent.
 */
async function notifyPost(row: Row): Promise<{ result: PostNotifyResult; emailed: Set<string> }> {
  const [{ members, prefs }, log, imageCount, mentionsByPost] = await Promise.all([
    candidates(),
    alreadyNotified(row.id),
    db()
      .select({ n: sql<number>`count(*)` })
      .from(postImages)
      .where(eq(postImages.postId, row.id))
      .then((rows) => rows[0]?.n ?? 0),
    postMentionsFor([row.id]),
  ])
  const recipients = recipientsFor(row, members, prefs)
  const pending = recipients.filter((r) => !log.has(r.userId))
  const result: PostNotifyResult = { sent: 0, logged: 0, failed: 0, skipped: recipients.length - pending.length }
  const emailed = new Set<string>()
  if (pending.length === 0) return { result, emailed }

  // Markørene byttes ut med navn før teksten sendes: ingen skal lese
  // `@[u:kd9…]` i innboksen. Chip-en er en ting for internsiden.
  const mentions = mentionsByPost.get(row.id) ?? []
  const text = mentionPlainText(row.body, mentions)
  const body = row.poll ? [text, 'Åpne innlegget for å se avstemningen.'].filter(Boolean).join('\n\n') : text
  // URL-en bygges fra BETTER_AUTH_URL, aldri fra request-origin (AGENTS.md).
  const url = `${new URL(env.BETTER_AUTH_URL).origin}/beskjeder/${row.id}`
  const mail = postEmail({
    title: rowHeading(row, postPlainText(body, row.format), 160),
    body,
    format: row.format,
    url,
    authorName: authorOf(row).name,
    important: row.importance === 'important',
    official: row.official,
    fromArchive: row.fromArchive,
    imageCount,
  })

  const outcomes: Array<{ userId: string; outcome: 'sent' | 'logged' | 'failed' }> = []
  for (const batch of chunk(pending, EMAIL_BATCH)) {
    const settled = await Promise.allSettled(
      batch.map((r) => sendEmail({ to: r.email!, subject: mail.subject, html: mail.html, text: mail.text })),
    )
    settled.forEach((res, i) => {
      const outcome =
        res.status !== 'fulfilled' ? 'failed' : res.value.ok ? 'sent' : res.value.fallback ? 'logged' : 'failed'
      result[outcome] += 1
      outcomes.push({ userId: batch[i]!.userId, outcome })
      // «Fikk denne personen beskjeden i denne utsendingen?» — grunnlaget for at
      // en omtalt mottaker ikke også får omtale-e-posten om samme innlegg.
      emailed.add(batch[i]!.userId)
    })
  }

  const sentAt = new Date()
  for (const batch of chunk(outcomes, LOG_BATCH)) {
    await db()
      .insert(notificationLog)
      .values(batch.map((o) => ({ postId: row.id, userId: o.userId, sentAt, outcome: o.outcome })))
      .onConflictDoNothing()
  }

  // Samme mottakere som e-posten, og like idempotent: `pending` er bare dem som
  // ikke hadde en rad i loggen. Tallet på app-ikonet regnes per mottaker.
  await pushSafely('beskjed', async () => {
    const message = postPushMessage({
      id: row.id,
      heading: rowHeading(row, postPlainText(body, row.format), 160),
      important: row.importance === 'important',
      official: row.official,
      fromArchive: row.fromArchive,
      authorName: authorOf(row).name,
    })
    const badges = await unreadCountsFor(pending.map((r) => ({ userId: r.userId, canSeeBoardPosts: r.canPublish })))
    await sendPushToUsers(
      pending.map((r) => r.userId),
      (userId) => ({ ...message, badge: badges.get(userId) }),
      { ttl: PUSH_TTL.post, urgency: row.importance === 'important' ? 'high' : 'normal' },
    )
  })
  return { result, emailed }
}

// ---------- Omtaler i innlegg ----------

/**
 * Markørene i et innlegg, validert mot målgruppen. Kaster ved første avvik, med
 * ÉN felles feilmelding (`MENTION_DENIED`).
 *
 * Regelen er den samme som i `addComment`, men spørsmålet er et annet: et
 * innlegg som ikke er publisert ennå har ingen lesere, så vi spør hvem som vil
 * kunne lese det med den målgruppen det får (`mentionableForAudience`).
 */
async function checkedPostMentions(body: string, audience: PostAudience): Promise<string[]> {
  const ids = parseMentions(body)
  if (ids.length === 0) return []
  const { members } = await mentionCandidates()
  const allowed = new Set(mentionableForAudience(audience, members).map((m) => m.userId))
  const error = mentionRejection(ids, allowed, MENTION_DENIED)
  if (error) throw new Error(error)
  return ids
}

/**
 * Skriver `post_mentions` slik teksten nå ser ut. Rader som fortsatt gjelder
 * røres IKKE — `notified_at` er sannheten om hvem som har fått e-post, og en
 * lagring skal ikke kunne nullstille den og sende alt på nytt.
 */
async function syncPostMentions(postId: string, userIds: string[]): Promise<void> {
  const d = db()
  const existing = await d.select({ userId: postMentions.userId }).from(postMentions).where(eq(postMentions.postId, postId))
  const wanted = new Set(userIds)
  const gone = existing.filter((r) => !wanted.has(r.userId)).map((r) => r.userId)
  if (gone.length > 0) {
    await d.delete(postMentions).where(and(eq(postMentions.postId, postId), inArray(postMentions.userId, gone)))
  }
  if (userIds.length > 0) {
    await d
      .insert(postMentions)
      .values(userIds.map((userId) => ({ postId, userId, notifiedAt: null })))
      .onConflictDoNothing()
  }
}

/**
 * E-post til dem som er omtalt i et PUBLISERT innlegg og ikke er varslet fra
 * før. Reglene, i den rekkefølgen de gjelder:
 *
 * 1. **Utkast varsler aldri.** Omtalen finnes, men ingen kan lese den ennå.
 * 2. **Én gang per omtale.** `notified_at` er merket; avpubliser/republiser og
 *    lagre-på-nytt sender aldri det samme to ganger.
 * 3. **Aldri deg selv**, aldri uten e-postadresse, aldri når `mentions: 'off'`.
 * 4. **Aldri dobbelt opp med beskjed-e-posten.** Den som akkurat fikk hele
 *    innlegget i innboksen (`postEmailed`) får ikke i tillegg en e-post om at
 *    hen er nevnt i det — men merkes som varslet, for hen ER varslet.
 * 5. Bare de som fortsatt kan LESE innlegget. Markørene er validert ved lagring;
 *    dette er beltet i tillegg til bukseselene.
 */
async function notifyPostMentions(row: Row, postEmailed: ReadonlySet<string>): Promise<void> {
  if (!row.publishedAt) return
  const rows = await db()
    .select({ userId: postMentions.userId, notifiedAt: postMentions.notifiedAt })
    .from(postMentions)
    .where(eq(postMentions.postId, row.id))
  if (rows.length === 0) return

  const { members, prefs } = await mentionCandidates()
  const readable = mentionableForAudience(row.audience, members)
  const { email, markNotified } = postMentionRecipients(
    rows.map((r) => r.userId),
    readable,
    {
      authorId: row.authorId ?? '',
      prefs,
      alreadyNotified: new Set(rows.filter((r) => r.notifiedAt !== null).map((r) => r.userId)),
      postEmailed,
    },
  )
  if (markNotified.length === 0) return

  if (email.length > 0) {
    const url = `${new URL(env.BETTER_AUTH_URL).origin}/beskjeder/${row.id}`
    const plain = mentionPlainText(
      postPlainText(row.body, row.format),
      readable.map((m) => ({ id: m.userId, name: m.name })),
    )
    const mail = postMentionEmail({
      authorName: row.authorName ?? OFFICIAL_AUTHOR,
      postHeading: rowHeading(row, plain, 160),
      excerpt: excerpt(plain),
      url,
    })
    for (const batch of chunk(email, EMAIL_BATCH)) {
      await Promise.allSettled(
        batch.map((r) => sendEmail({ to: r.email!, subject: mail.subject, html: mail.html, text: mail.text })),
      )
    }
    // Samme regel som e-posten: ikke til dem som nettopp fikk hele beskjeden.
    await pushSafely('omtale i innlegg', () =>
      sendPushToUsers(
        email.map((r) => r.userId),
        mentionPushMessage({
          postId: row.id,
          authorName: row.authorName ?? OFFICIAL_AUTHOR,
          excerpt: plain,
          where: 'post',
        }),
        { ttl: PUSH_TTL.mention, urgency: 'high' },
      ),
    )
  }

  // Merket settes for ALLE som er ferdigbehandlet — også dem som fikk
  // beskjed-e-posten i stedet. Uten det ville neste publisering sendt dem
  // omtale-e-posten «til gode».
  const notifiedAt = new Date()
  for (const batch of chunk(markNotified, LOG_BATCH)) {
    await db()
      .update(postMentions)
      .set({ notifiedAt })
      .where(and(eq(postMentions.postId, row.id), inArray(postMentions.userId, batch)))
  }
}
