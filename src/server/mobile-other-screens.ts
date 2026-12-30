import { getCalendar } from './calendar';
import * as settings from './settings';
import * as events from './event-meta';
import * as posts from './posts';
import * as downloads from './downloads';
import { hasPermission, type Me } from './access';
import { MobileError } from '../lib/mobile-http';
import { mentionPlainText, mentionDraft } from '../lib/mentions';
import { postPlainText } from '../lib/markdown';
import { postEmailFrom } from '../lib/posts';
import { pollPrivacyLabel, pollVotersLabel, type Poll } from '../lib/polls';
import { MAX_PINNED_POSTS, sortPinned } from '../lib/pins';
import { mobileMediaRow } from '../lib/message-media';
import { reactionsText } from '../lib/reactions';
import { CALLOUT_KIND_LABEL, CALLOUT_STATUS_LABEL, calloutCountLabel, calloutMineLabel } from '../lib/callouts';
import type { CalloutDetail } from './callout-store';
import { ATTENDANCE_LABELS, effectiveStatus } from '../lib/attendance';
import { filterAction, action, multi, choice, field, link, options, remove, row, section, select, text, dateLabel, directions, attendanceChoices, type Screen, type Field, type Values } from './mobile-ui';
/**
 * «Kan du?» i appen (tillegg november 2026). Skjermene tegnes av serveren, så
 * knappene virker uten en ny appversjon. Innsynet kommer ferdig fra `getPost`.
 */
function calloutSection(postId: string, c: CalloutDetail) {
    const when = [c.eventDate ? dateLabel(`${c.eventDate}T12:00:00Z`) : null, c.startTime ? `kl. ${c.startTime}` : null, c.location].filter(Boolean).join(' · ');
    const answers = c.state.allowed.map(status => action('callouts.respondToCallout', `${c.mine?.status === status ? '✓ ' : ''}${CALLOUT_STATUS_LABEL[status]}`, { postId, status }));
    const note = c.mine && c.state.allowed.length > 0 ? [action('callouts.respondToCallout', c.mine.note ? 'Endre merknad' : 'Legg til merknad', { postId, status: c.mine.status, note: c.mine.note ?? '' }, [field('note', 'Merknad til den ansvarlige', 'multiline', { nullable: true })])] : [];
    const names = (people: Array<{ name: string }>) => people.map(p => p.name).join(', ');
    return section('callout', `Kan du? · ${CALLOUT_KIND_LABEL[c.kind]}`, [
        row('callout-when', when || 'Uten dato', c.respondBy ? `Svar innen ${dateLabel(`${c.respondBy}T12:00:00Z`)}` : c.state.message, { actions: [...answers, ...note] }),
        ...(c.mine ? [row('callout-mine', calloutMineLabel(c.kind, c.mine.status, c.isCrew), c.mine.note ?? '')] : []),
        row('callout-yes', calloutCountLabel(c.yesCount, c.needed), names(c.yes)),
        ...(c.manage ? [
            row('callout-maybe', `Usikker: ${c.manage.maybe.length}`, names(c.manage.maybe)),
            row('callout-no', `Kan ikke: ${c.manage.no.length}`, c.manage.no.map(p => p.note ? `${p.name} («${p.note}»)` : p.name).join(', ')),
            row('callout-none', `Ikke svart: ${c.manage.unanswered.length}`, names(c.manage.unanswered)),
        ] : []),
    ]);
}
function pollSection(poll: Poll, published: boolean, canEdit: boolean) {
    const controls = [];
    if (published && !poll.closed) {
        const options = poll.options.map((label, i) => choice(String(i), label));
        const title = poll.mine.length ? 'Endre stemme' : 'Stem';
        controls.push(poll.multiple
            ? action('polls.voteInPoll', title, { id: poll.id, choices: poll.mine.map(String) }, [multi('choices', 'Velg ett eller flere', options)])
            : action('polls.voteInPoll', title, { id: poll.id, choice: poll.mine.length ? String(poll.mine[0]) : null }, [{ ...select('choice', 'Velg ett alternativ', options), required: true }]));
        if (poll.mine.length) controls.push(action('polls.voteInPoll', 'Trekk stemmen', { id: poll.id, choices: [] }));
    }
    if (published && canEdit) controls.push(action('polls.setPollClosed', poll.closed ? 'Åpne avstemningen igjen' : 'Avslutt avstemningen', { id: poll.id, closed: !poll.closed }));
    return section('poll', 'Avstemning', [
        row('poll-question', poll.question, [poll.closed ? 'Avsluttet' : null, pollVotersLabel(poll.voters), pollPrivacyLabel(poll.showVoters)].filter(Boolean).join(' · '), { actions: controls }),
        ...poll.options.map((label, i) => row('poll-' + i, (poll.mine.includes(i) ? '✓ ' : '') + label, [poll.counts[i] === 1 ? '1 stemme' : poll.counts[i] + ' stemmer', poll.voterNames?.[i].join(', ')].filter(Boolean).join(' · '))),
    ]);
}

export async function otherScreen(path: string[], me: Me, query: URLSearchParams): Promise<Screen | null> {
    const [area, id, sub] = path;
    if (area === 'calendar') {
        const d = await getCalendar();
        return { title: 'Kalender', searchable: true, subtitle: d.error ? 'Kalenderen er midlertidig utilgjengelig.' : undefined, sections: [section('events', 'Aktiviteter', d.events.filter(e => e.title.toLowerCase().includes((query.get('q') ?? '').toLowerCase())).map(e => link(e.projectId ? 'projects/' + e.projectId : e.postId ? 'posts/' + e.postId : 'events/' + e.occurrenceKey, e.title, new Date(e.start).toLocaleString('nb-NO', { timeZone: 'Europe/Oslo' }) + (d.keysWithPlan.includes(e.occurrenceKey) ? ' · Øvingsplan' : ''))))] };
    }
    if (area === 'settings') {
        if (!hasPermission(me, 'settings.manage'))
            throw new MobileError(403, 'forbidden', 'Du har ikke tilgang til administrasjon.');
        const d = await settings.getSettingsData();
        const fields: Field[] = [field('nameNo', 'Norsk navn', 'text', { required: true }), field('nameEn', 'Engelsk navn', 'text', { required: true }), select('section', 'Seksjon', d.sections.map(s => choice(s))), field('aliases', 'Alias — ett per linje', 'lines'), select('parentId', 'Overordnet stemme', options(d.parts.filter(p => !p.parentId), p => p.id, p => p.nameNo), true)];
        if (!id)
            return { title: 'Administrasjon', sections: [section('parts', 'Besetning', d.parts.map(p => link('settings/parts/' + p.id, p.nameNo, `${p.parentId ? 'Understemme · ' : ''}${p.inUse} i bruk`))), section('roles', 'Roller', d.roles.map(r => link('settings/roles/' + r.id, r.name, `${r.memberCount} medlemmer / invitasjoner`)))], actions: [action('settings.createPart', 'Ny stemme', { section: 'cornet', aliases: [], parentId: null }, fields), action('settings.createRole', 'Ny rolle', {}, [field('name', 'Rollenavn', 'text', { required: true })])] };
        if (id === 'parts') {
            const p = d.parts.find(p => p.id === sub);
            if (!p)
                throw new MobileError(404, 'not_found', 'Stemmen finnes ikke.');
            return { title: p.nameNo, sections: [section('part', 'Besetning', [text('en', 'Engelsk navn', p.nameEn), text('aliases', 'Alias', p.aliases.join('\n')), text('section', 'Seksjon', p.section)])], actions: [action('settings.updatePart', 'Rediger stemme', { id: p.id, nameNo: p.nameNo, nameEn: p.nameEn, section: p.section, aliases: p.aliases, parentId: p.parentId }, fields), action('settings.movePart', 'Flytt stemme', { id: p.id, direction: 'up' }, [select('direction', 'Retning', directions)]), action('settings.movePartTo', 'Plasser etter', { id: p.id, afterId: null }, [select('afterId', 'Etter stemme (tom = først)', options(d.parts.filter(x => x.id !== p.id && x.parentId === p.parentId), x => x.id, x => x.nameNo), true)]), ...(p.fileCount === 0 ? [remove('settings.deletePart', 'Slett stemme', { id: p.id })] : [])] };
        }
        if (id === 'roles') {
            const r = d.roles.find(r => r.id === sub);
            if (!r)
                throw new MobileError(404, 'not_found', 'Rollen finnes ikke.');
            return { title: r.name, sections: [section('permissions', 'Tilganger', d.permissionCatalog.map(p => row(p.key, p.label, p.hint, { body: r.isAdmin || r.permissions.includes(p.key) ? 'Tillatt' : 'Ikke tillatt', actions: r.isAdmin ? [] : [action('settings.setRolePermission', 'Endre tilgang', { roleId: r.id, permission: p.key, enabled: r.permissions.includes(p.key) }, [field('enabled', p.label, 'toggle')], { message: 'Endringen gjelder alle med denne rollen.' })] })))], actions: [action('settings.renameRole', 'Endre rollenavn', { roleId: r.id, name: r.name }, [field('name', 'Navn', 'text', { required: true })]), ...(!r.isSystem && r.memberCount === 0 ? [remove('settings.deleteRole', 'Slett rolle', { roleId: r.id })] : [])] };
        }
    }
    if (area === 'events' && id) {
        const d = await events.getEventDetail({ data: { occurrenceKey: id } });
        const sections = [section('event', 'Aktivitet', [text('date', 'Dato', d.event?.start ? new Date(d.event.start).toLocaleString('nb-NO', { timeZone: 'Europe/Oslo' }) : dateLabel(d.snapshot?.start)), text('location', 'Sted', d.event?.location), text('description', 'Beskrivelse', d.event?.description), ...(!d.found ? [text('missing', 'Kalender', 'Aktiviteten finnes ikke lenger i kalenderens tidsvindu.')] : []), ...(d.linkedProject ? [link('projects/' + d.linkedProject.id, 'Tilknyttet prosjekt', d.linkedProject.name)] : [])]), section('plan', 'Øvingsplan', d.setlist.map(s => row(s.id, s.workTitle || s.customTitle || 'Punkt', s.note ?? '', { ...(s.workLink ? { path: 'archive/' + s.workId } : {}), actions: d.canManagePlan ? [action('event-meta.updateSetlistItem', 'Rediger punkt', { occurrenceKey: id, id: s.id, customTitle: s.customTitle ?? '', note: s.note ?? '' }, [field('customTitle', 'Egen tittel'), field('note', 'Merknad', 'multiline')]), action('event-meta.moveSetlistItem', 'Flytt punkt', { occurrenceKey: id, id: s.id, direction: 'up' }, [select('direction', 'Retning', directions)]), remove('event-meta.removeSetlistItem', 'Fjern punkt', { occurrenceKey: id, id: s.id })] : [] }))), section('summary', 'Oppmøte', Object.entries(d.counts).filter(([k, v]) => k === 'attending' || k === 'total' || v > 0).map(([k, v]) => row(k, ({ attending: 'Kommer', notAttending: 'Kan ikke', unsure: 'Usikker', total: 'Totalt' } as Record<string, string>)[k] ?? k, String(v))))];
        for (const g of d.groups ?? [])
            sections.push(section(g.section, g.label, g.members.map(m => row(m.userId, m.name, [m.partName, ATTENDANCE_LABELS[effectiveStatus(m.status)]].filter(Boolean).join(' · '), { body: effectiveStatus(m.status) === 'attending' ? undefined : (m.comment ?? undefined), actions: m.canEdit ? [action('event-meta.setMemberAttendance', 'Registrer fravær', { occurrenceKey: id, userId: m.userId, status: effectiveStatus(m.status), comment: m.comment ?? '' }, [select('status', 'Oppmøte', attendanceChoices(m.status)), field('comment', 'Merknad', 'multiline')])] : [] }))));
        const actions = [action('event-meta.setMyAttendance', effectiveStatus(d.myAttendance?.status) === 'not_attending' ? 'Endre fravær' : 'Kan ikke komme', { occurrenceKey: id, status: 'not_attending', comment: d.myAttendance?.comment ?? '' }, [select('status', 'Oppmøte', attendanceChoices(d.myAttendance?.status)), field('comment', 'Merknad', 'multiline')])];
        if (d.canManagePlan) {
            const w = await events.searchWorksForEvent({ data: {} });
            actions.push(action('event-meta.addSetlistItem', 'Legg til i øvingsplan', { occurrenceKey: id, workId: null }, [{ ...select('workId', 'Verk (eller skriv egen tittel)', options(w.works, w => w.id, w => w.title), true), lookup: 'event-works' }, field('customTitle', 'Egen tittel'), field('note', 'Merknad', 'multiline')]), action('event-meta.setLinkedProject', 'Koble til prosjekt', { occurrenceKey: id, projectId: d.linkedProject?.id ?? null }, [select('projectId', 'Prosjekt', options(d.projectOptions, p => p.id, p => p.name), true)]));
        }
        return { title: d.event?.title ?? d.snapshot?.summary ?? 'Aktivitet', sections, actions };
    }
    if (area === 'posts') {
        const fields: Field[] = [field('title', 'Tittel (valgfritt)'), field('body', 'Tekst', 'multiline', { required: true }), select('format', 'Tekstformat', [choice('plain_text', 'Vanlig tekst'), choice('markdown', 'Markdown')])];
        const privilegedFields: Field[] = [select('audience', 'Mottakere', [choice('all', 'Hele korpset'), choice('board', 'Bare styret')]), select('importance', 'Viktighet', [choice('normal', 'Vanlig'), choice('important', 'Viktig')]), field('official', 'Fra styret', 'toggle')];
        const archiveFields: Field[] = [select('importance', 'Viktighet', [choice('normal', 'Vanlig'), choice('important', 'Viktig')]), field('fromArchive', 'Fra notearkivar', 'toggle')];
        if (!id) {
            const d = await posts.listPosts();
            // Tillegg (november 2026): «Festet» først, når noe er festet.
            const pinned = sortPinned(d.posts.filter(p => p.pinned));
            const newPoll = action('posts.createPost', 'Ny avstemning', {
                body: '', format: 'plain_text', audience: 'all', importance: 'normal', official: false, pollQuestion: '', pollOptions: [], pollMultiple: false, pollShowVoters: false,
            }, [
                field('pollQuestion', 'Spørsmål', 'text', { required: true }),
                field('pollOptions', 'Alternativer', 'lines', { required: true, hint: 'Skriv ett alternativ per linje (2–10).' }),
                field('pollMultiple', 'Tillat flere valg', 'toggle'),
                field('pollShowVoters', 'Vis hvem som har stemt', 'toggle'),
                field('body', 'Tekst (valgfri)', 'multiline'),
                ...(d.canPublish ? privilegedFields : []),
            ]);
            return { title: 'Innlegg og utkast', sections: [...(pinned.length ? [section('pinned', 'Festet', pinned.map(p => link('posts/' + p.id, p.heading, postEmailFrom(p.author.name, p.official, p.fromArchive))))] : []), section('drafts', 'Utkast', d.drafts.map(p => link('posts/' + p.id, p.heading, postEmailFrom(p.author.name, p.official, p.fromArchive)))), section('posts', 'Publisert', d.posts.map(p => link('posts/' + p.id, p.heading, postEmailFrom(p.author.name, p.official, p.fromArchive))))], actions: [action('posts.createPost', 'Nytt utkast', { format: 'plain_text', audience: 'all', importance: 'normal', official: false }, [...fields, ...(d.canPublish ? [...privilegedFields, field('fromArchive', 'Fra notearkivar', 'toggle')] : d.canArchive ? archiveFields : [])]), newPoll] };
        }
        const d = await posts.getPost({ data: { id } });
        const p = d.post;
        if (d.poll) fields[1] = field('body', 'Tekst (valgfri)', 'multiline');
        const canArchiveEdit = d.canArchive && p.canEdit && !p.official && p.audience === 'all';
        const editValues: Values = { id, title: p.title ?? '', body: mentionDraft(p.body, p.mentions).text, format: p.format, audience: p.audience, importance: p.importance, official: p.official, fromArchive: p.fromArchive };
        const actions = [action('posts.toggleReaction', p.likedByMe ? 'Fjern liker' : 'Lik innlegg', { postId: id }), action('posts.addComment', 'Kommenter', { postId: id }, [field('body', 'Kommentar', 'multiline', { required: true })])];
        if (p.canEdit)
            actions.push(action('posts.updatePost', 'Rediger innlegg', editValues, [...fields, ...(d.canPublish ? [...privilegedFields, field('fromArchive', 'Fra notearkivar', 'toggle')] : canArchiveEdit ? archiveFields : [])], { mentions: mentionDraft(p.body, p.mentions).chosen }), action('upload.image', 'Legg til bilde', { postId: id }, [], { upload: 'image' }), ...(p.publishedAt ? [action('posts.unpublishPost', 'Flytt til utkast', { id })] : [action('posts.publishPost', 'Publiser', { id, sendEmail: false }, d.canPublish || canArchiveEdit ? [field('sendEmail', 'Send beskjed på e-post', 'toggle')] : [])]), remove('posts.deletePost', 'Slett innlegg', { id }));
        // Festing (tillegg, november 2026): samme gate som på nettsiden, håndhevet i `setPostPinned`.
        if (d.canPublish && p.publishedAt) {
            const untilField = field('until', 'Festet til og med (tom = til noen løsner det)', 'date', { nullable: true });
            if (p.pinned)
                actions.push(action('posts.setPostPinned', 'Endre festingen', { id, pinned: true, until: p.pinnedUntil }, [untilField]), action('posts.setPostPinned', 'Løsne fra toppen', { id, pinned: false }));
            else
                actions.push(action('posts.setPostPinned', 'Fest øverst på veggen', { id, pinned: true, until: null }, [untilField], { message: `Står øverst på veggen for alle som kan se innlegget. Inntil ${MAX_PINNED_POSTS} kan være festet samtidig.` }));
        }
        if (d.delivery)
            actions.push(action('posts.resendPostNotifications', 'Send beskjedvarsler på nytt', { id }, [], { message: 'Sender e-post til mottakerne etter nettsidens regler.' }));
        return { title: p.heading, sections: [section('post', postEmailFrom(p.author.name, p.official, p.fromArchive), [row('body', '', p.publishedAt ? dateLabel(p.publishedAt) : 'Utkast', { body: mentionPlainText(postPlainText(p.body, p.format), p.mentions), ...(p.format === 'markdown' ? { markdown: mentionPlainText(p.body, p.mentions) } : {}) }), row('reactions', 'Reaksjoner', reactionsText(p.reactions) || 'Ingen ennå'), ...p.images.map(i => row(i.id, 'Bilde', i.fileName, { imagePath: '/api/post-images/' + i.id, actions: p.canEdit ? [remove('posts.deletePostImage', 'Slett bilde', { id: i.id })] : [] }))]), ...(d.poll ? [pollSection(d.poll, p.publishedAt !== null, p.canEdit)] : []), ...(d.callout ? [calloutSection(id, d.callout)] : []), section('comments', 'Kommentarer', d.comments.map(c => row(c.id, c.author.name, dateLabel(c.createdAt), { ...mobileMediaRow(mentionPlainText(c.body, c.mentions), c.media), actions: c.canDelete ? [remove('posts.deleteComment', 'Slett kommentar', { id: c.id })] : [] }))), ...(d.delivery ? [section('delivery', 'E-postlevering', Object.entries(d.delivery).map(([k, v]) => row(k, ({ sent: 'Sendt', logged: 'Logget', failed: 'Feilet', pending: 'Venter' } as Record<string, string>)[k] ?? k, String(v))))] : [])], actions };
    }
    if (area === 'downloads') {
        const page = Number(query.get('page') ?? 1);
        const pagePath = (n: number) => { const p = new URLSearchParams(query); p.delete('screen'); p.set('page', String(n)); return 'downloads?' + p.toString(); };
        const d = await downloads.listDownloads({ data: { ...Object.fromEntries(query), page } as never });
        return { title: 'Filtilganger', actions: [filterAction([select('projectId', 'Prosjekt', options(d.options.projects, p => p.id, p => p.name), true), select('workId', 'Verk', options(d.options.works, w => w.id, w => w.title), true), select('userId', 'Medlem', options(d.options.members, m => m.id, m => m.name), true), select('shareLinkId', 'Vikarlenke', options(d.options.shares, s => s.id, s => s.recipientName), true), field('from', 'Fra dato', 'date', { nullable: true }), field('to', 'Til dato', 'date', { nullable: true })], query)], sections: [section('log', `${d.total} filtilganger`, d.rows.map(r => row(r.id, r.workTitle ?? r.fileName, [r.userName ?? r.shareRecipient ?? 'Ukjent', dateLabel(r.at), r.fileName].filter(Boolean).join(' · ')))), section('pages', 'Sider', [...(page > 1 ? [link(pagePath(page - 1), 'Forrige side')] : []), ...(page * d.pageSize < d.total ? [link(pagePath(page + 1), 'Neste side')] : [])])] };
    }
    return null;
}
