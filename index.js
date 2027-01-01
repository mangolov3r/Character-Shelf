const KEY = 'characterShelf';
const ctx = () => SillyTavern.getContext();
// 설치된 폴더 이름 (업데이트 API에 필요)
const DIR = decodeURIComponent(new URL('.', import.meta.url).pathname.split('/').filter(Boolean).pop());

let dlg, view = 'all', query = '', sort = 'name', selecting = false, undo = null;
const picked = new Set();
let stackOpen = null, dupes = null, scanning = false;
const OLD_DAYS = 90;
const isOld = c => !c.date_last_chat || Date.now() - c.date_last_chat > OLD_DAYS * 864e5;
const stackKey = c => (baseName(c.name) || c.name).toLowerCase();
const SPECIAL = ['all', 'fav', 'none', 'old', 'dupe', 'auto'];

function state() {
    const s = ctx().extensionSettings;
    s[KEY] ??= { folders: [], map: {} }; // folders: {id,name,parent}, map: avatar -> folderId
    return s[KEY];
}
const save = () => ctx().saveSettingsDebounced();
const snapshot = () => { undo = JSON.stringify(state()); };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const folder = id => state().folders.find(f => f.id === id);
const children = id => state().folders.filter(f => (f.parent ?? null) === id).sort((a, b) => a.name.localeCompare(b.name));
const idsUnder = id => [id, ...children(id).flatMap(c => idsUnder(c.id))];

function el(tag, cls = '', text = '') {
    const n = document.createElement(tag);
    n.className = cls;
    if (text) n.textContent = text;
    return n;
}
function button(text, onClick, cls = '') {
    const b = el('button', 'cs-btn ' + cls, text);
    b.type = 'button';
    b.onclick = onClick;
    return b;
}
function say(text) {
    const s = dlg?.querySelector('.cs-status');
    if (s) s.textContent = text;
}

function move(avatars, folderId) {
    if (!avatars.length) return;
    snapshot();
    for (const a of avatars) folderId ? state().map[a] = folderId : delete state().map[a];
    save();
    picked.clear();
    selecting = false;
    render();
    say(`${avatars.length}명 → ${folderId ? folder(folderId).name : '미분류'}`);
}

async function ask(title, value = '') {
    const r = await ctx().Popup.show.input(title, '', value);
    return typeof r === 'string' ? r.trim() : '';
}
function addFolder(name, parent = null) {
    const f = { id: uid(), name, parent };
    state().folders.push(f);
    return f;
}
async function newFolder(parent = null) {
    const name = await ask(parent ? '하위 폴더 이름' : '새 폴더 이름');
    if (!name) return;
    snapshot();
    const f = addFolder(name, parent);
    save();
    if (picked.size) return move([...picked], f.id);
    view = f.id;
    render();
}
async function renameFolder(f) {
    const name = await ask('폴더 이름 변경', f.name);
    if (!name) return;
    snapshot();
    f.name = name;
    save();
    render();
}
async function deleteFolder(f) {
    const ok = await ctx().Popup.show.confirm('폴더 삭제', '캐릭터는 삭제되지 않고 상위 폴더(없으면 미분류)로 이동합니다.');
    if (!ok) return;
    snapshot();
    const s = state();
    for (const [a, id] of Object.entries(s.map)) {
        if (id === f.id) f.parent ? s.map[a] = f.parent : delete s.map[a];
    }
    for (const c of children(f.id)) c.parent = f.parent;
    s.folders = s.folders.filter(x => x.id !== f.id);
    view = f.parent ?? 'all';
    save();
    render();
}

// ── 자동 정리 제안 ──
export function baseName(name) {
    return name
        .replace(/[([{（【［][^)\]}）】］]*[)\]}）】］]/g, ' ')
        .replace(/(^|[\s_\-|:])(alt(ernate)?|ver(sion)?\.?\s*\d*|v\d+(\.\d+)*|au)(?=$|[\s_\-|:.\d])/gi, ' ')
        .replace(/\s+[-|:~–—]\s+.*$/, '')
        .replace(/[\s_\-|:.]+$/, '')
        .replace(/\s+/g, ' ')
        .trim();
}
function suggestions() {
    const groups = new Map();
    const add = (kind, name, avatar) => {
        if (!name) return;
        const k = kind + '|' + name.toLowerCase();
        if (!groups.has(k)) groups.set(k, { kind, name, avatars: [] });
        groups.get(k).avatars.push(avatar);
    };
    for (const c of ctx().characters) {
        if (state().map[c.avatar]) continue; // 이미 정리한 캐릭터는 건드리지 않음
        add('alt', baseName(c.name), c.avatar);
        add('세계관', c.data?.extensions?.world, c.avatar);
    }
    return [...groups.values()].filter(g => g.avatars.length > 1).sort((a, b) => b.avatars.length - a.avatars.length);
}
function showSuggestions(main) {
    const list = suggestions();
    main.append(el('div', 'cs-hint', list.length ? '미분류 캐릭터 중 묶을 수 있는 후보입니다. 확인 후 [묶기]를 누르세요.' : '제안할 묶음이 없습니다.'));
    for (const g of list) {
        const row = el('div', 'cs-sugg');
        const names = g.avatars.map(a => ctx().characters.find(c => c.avatar === a)?.name).join(', ');
        const info = el('div', 'cs-sugg-info');
        info.append(el('b', '', `${g.kind} · ${g.name} (${g.avatars.length})`), el('small', '', names));
        row.append(info, button('묶기', () => {
            snapshot();
            const f = state().folders.find(x => x.name.toLowerCase() === g.name.toLowerCase()) ?? addFolder(g.name);
            for (const a of g.avatars) state().map[a] ??= f.id;
            save();
            render();
        }));
        main.append(row);
    }
}

// ── 목록 ──
function visible() {
    const q = query.toLowerCase();
    const { map } = state();
    const scope = folder(view) ? new Set(idsUnder(view)) : null;
    const list = ctx().characters.filter(c => {
        if (q) return [c.name, c.data?.creator, c.data?.character_version, ...(c.data?.tags ?? [])].join(' ').toLowerCase().includes(q);
        if (view === 'none') return !map[c.avatar];
        if (view === 'fav') return c.fav === true || c.fav === 'true';
        if (view === 'old') return isOld(c);
        return scope ? scope.has(map[c.avatar]) : true;
    });
    const by = {
        name: (a, b) => a.name.localeCompare(b.name),
        recent: (a, b) => (b.date_last_chat || 0) - (a.date_last_chat || 0),
        added: (a, b) => (b.date_added || 0) - (a.date_added || 0),
    };
    return list.sort(by[sort]);
}
async function openCharacter(avatar) {
    const id = ctx().characters.findIndex(c => c.avatar === avatar);
    if (id < 0) return;
    dlg.close();
    await ctx().selectCharacterById(id);
}
function card(c, group = [c]) {
    const ids = group.map(x => x.avatar);
    const all = () => ids.every(a => picked.has(a));
    const pick = () => ids.forEach(a => picked.add(a));
    const n = el('div', 'cs-card' + (all() ? ' picked' : '') + (group.length > 1 ? ' stack' : ''));
    n.draggable = matchMedia('(pointer: fine)').matches;
    n.tabIndex = 0;
    const img = el('img');
    img.loading = 'lazy';
    img.draggable = false;
    img.src = ctx().getThumbnailUrl('avatar', c.avatar);
    n.append(img, el('span', 'cs-name', c.name));
    if (c.data?.character_version) n.append(el('small', '', c.data.character_version));
    n.title = c.name;
    if (group.length > 1) n.append(el('b', 'cs-count', String(group.length)));
    let timer, long = false;
    const cancel = () => clearTimeout(timer);
    n.onpointerdown = e => {
        long = false;
        if (e.pointerType === 'mouse') return;
        timer = setTimeout(() => { long = true; selecting = true; pick(); n.classList.add('picked'); renderBar(); }, 500);
    };
    n.onpointerup = n.onpointerleave = n.onpointercancel = cancel;
    n.oncontextmenu = e => e.preventDefault();
    n.onclick = e => {
        if (long) return;
        if (e.ctrlKey || e.metaKey) selecting = true;
        if (selecting) {
            const on = !all();
            ids.forEach(a => on ? picked.add(a) : picked.delete(a));
            n.classList.toggle('picked', on);
            return renderBar();
        }
        if (group.length > 1) { stackOpen = stackKey(c); return render(); }
        openCharacter(c.avatar);
    };
    n.onkeydown = e => { if (e.key === 'Enter') n.click(); };
    n.ondragstart = e => {
        e.dataTransfer.setData('text/cs', JSON.stringify(all() ? [...picked] : ids));
    };
    return n;
}

function navItem(label, id, count, depth = 0, droppable = true) {
    const b = button('', () => { view = id; query = ''; stackOpen = null; dlg.querySelector('.cs-search').value = ''; render(); }, 'cs-nav' + (view === id ? ' on' : ''));
    b.style.setProperty('--depth', depth);
    const f = folder(id);
    if (f?.color) b.style.setProperty('--folder', f.color);
    if (f?.cover && ctx().characters.some(c => c.avatar === f.cover)) {
        const img = el('img', 'cs-cover');
        img.src = ctx().getThumbnailUrl('avatar', f.cover);
        b.append(img);
        label = label.replace('📁 ', '');
    }
    b.append(el('span', '', label), el('small', '', count === '' ? '' : String(count)));
    if (droppable) {
        const target = folder(id) ? id : null;
        b.ondragover = e => { e.preventDefault(); b.classList.add('over'); };
        b.ondragleave = () => b.classList.remove('over');
        b.ondrop = e => {
            e.preventDefault();
            const raw = e.dataTransfer.getData('text/cs');
            if (raw) move(JSON.parse(raw), target);
        };
    }
    return b;
}
function renderNav() {
    const nav = dlg.querySelector('.cs-side');
    const chars = ctx().characters;
    const { map } = state();
    nav.replaceChildren(
        navItem('전체', 'all', chars.length, 0, false),
        navItem('★ 즐겨찾기', 'fav', chars.filter(c => c.fav === true || c.fav === 'true').length, 0, false),
        navItem('미분류', 'none', chars.filter(c => !map[c.avatar]).length),
        navItem('💤 오래 안 본', 'old', chars.filter(isOld).length, 0, false),
    );
    const walk = (parent, depth) => children(parent).forEach(f => {
        const ids = new Set(idsUnder(f.id));
        nav.append(navItem('📁 ' + f.name, f.id, chars.filter(c => ids.has(map[c.avatar])).length, depth));
        walk(f.id, depth + 1);
    });
    walk(null, 0);
    nav.append(button('＋ 새 폴더', () => newFolder(), 'cs-nav'), navItem('✨ 자동 정리', 'auto', '', 0, false), navItem('🔍 중복 찾기', 'dupe', '', 0, false));
}
function renderBar() {
    const bar = dlg.querySelector('.cs-bar');
    bar.replaceChildren();
    const f = folder(view);
    if (selecting) {
        const sel = el('select', 'cs-move');
        sel.append(new Option(`${picked.size}명 이동할 폴더…`, ''), new Option('미분류', 'none'));
        const walk = (parent, depth) => children(parent).forEach(x => {
            sel.append(new Option('　'.repeat(depth) + x.name, x.id));
            walk(x.id, depth + 1);
        });
        walk(null, 0);
        sel.append(new Option('＋ 새 폴더', 'new'));
        sel.onchange = () => {
            if (!picked.size) { sel.value = ''; return say('캐릭터를 먼저 선택하세요.'); }
            if (sel.value === 'new') return newFolder();
            move([...picked], sel.value === 'none' ? null : sel.value);
        };
        bar.append(sel);
        if (f && picked.size === 1) bar.append(button('🖼 대표 이미지', () => {
            snapshot();
            f.cover = [...picked][0];
            save();
            selecting = false;
            picked.clear();
            render();
        }));
        bar.append(
            button('모두 선택', () => { visible().forEach(c => picked.add(c.avatar)); render(); }),
            button('취소', () => { selecting = false; picked.clear(); render(); }));
        return;
    }
    bar.append(
        button('☑ 선택', () => { selecting = true; render(); }),
        button('🎲 랜덤', () => { const l = visible(); if (l.length) openCharacter(l[Math.floor(Math.random() * l.length)].avatar); }));
    if (undo) bar.append(button('↩ 되돌리기', () => {
        ctx().extensionSettings[KEY] = JSON.parse(undo);
        undo = null;
        if (!SPECIAL.includes(view) && !folder(view)) view = 'all';
        save();
        render();
    }));
    if (stackOpen) bar.prepend(button('← 겹치기로', () => { stackOpen = null; render(); }));
    bar.append(button(state().stack ? '🗂 alt 겹침 ✓' : '🗂 alt 겹치기', () => {
        state().stack = !state().stack;
        stackOpen = null;
        save();
        render();
    }));
    if (view === 'all') bar.append(button('💾 백업', backup), button('📥 복원', restore));
    if (f) {
        const color = el('input', 'cs-color');
        color.type = 'color';
        color.title = '폴더 색상';
        color.value = f.color || '#e18a24';
        color.onchange = () => { snapshot(); f.color = color.value; save(); render(); };
        bar.append(color);
    }
    if (f) bar.append(
        button('＋ 하위', () => newFolder(f.id)),
        button('✏ 이름', () => renameFolder(f)),
        button('🗑 삭제', () => deleteFolder(f)));
}
function render() {
    if (!dlg?.open) return;
    const main = dlg.querySelector('.cs-main');
    const top = main.scrollTop;
    renderNav();
    renderBar();
    main.replaceChildren();
    if (view === 'auto' && !query) return showSuggestions(main);
    if (view === 'dupe' && !query) return showDupes(main);
    let list = visible();
    if (stackOpen) list = list.filter(c => stackKey(c) === stackOpen);
    if (!list.length) main.append(el('div', 'cs-hint', '표시할 캐릭터가 없습니다.'));
    let groups = list.map(c => [c]);
    if (state().stack && !stackOpen) {
        const by = new Map();
        for (const c of list) by.has(stackKey(c)) ? by.get(stackKey(c)).push(c) : by.set(stackKey(c), [c]);
        groups = [...by.values()];
    }
    main.append(...groups.map(g => card(g[0], g)));
    main.scrollTop = top;
}

// ── 중복 카드 ──
const FIELDS = ['description', 'personality', 'scenario', 'first_mes', 'mes_example', 'system_prompt', 'post_history_instructions'];
export function findDupes(cards) {
    const used = new Set();
    const result = [];
    const pass = (label, keyOf) => {
        const groups = new Map();
        for (const c of cards) {
            const k = keyOf(c);
            if (!k) continue;
            groups.has(k) ? groups.get(k).push(c.avatar) : groups.set(k, [c.avatar]);
        }
        for (const avatars of groups.values()) {
            // 앞 단계에서 이미 같은 묶음으로 보고한 경우는 건너뜀
            if (avatars.length < 2 || result.some(r => avatars.every(a => r.avatars.includes(a)))) continue;
            result.push({ label, avatars });
        }
    };
    const text = (c, f) => String(c.data?.[f] ?? c[f] ?? '').replace(/\s+/g, ' ').trim();
    const body = c => FIELDS.map(f => text(c, f));
    pass('본문 완전 일치', c => body(c).some(Boolean) && JSON.stringify([body(c), c.data?.alternate_greetings ?? [], c.data?.character_book?.entries ?? []]));
    pass('설명·첫 메시지 일치', c => text(c, 'description') && JSON.stringify([text(c, 'description'), text(c, 'first_mes')]));
    pass('이름·제작자 같음 (alt일 수 있음)', c => c.name && JSON.stringify([c.name.toLowerCase().trim(), c.data?.creator ?? '']));
    return result;
}
async function scan() {
    if (scanning) return;
    scanning = true;
    const list = [...ctx().characters];
    const cards = [];
    let failed = 0;
    try {
        for (let i = 0; i < list.length; i += 5) {
            say(`카드 읽는 중… ${i}/${list.length}`);
            await Promise.all(list.slice(i, i + 5).map(async c => {
                try {
                    const res = await fetch('/api/characters/get', {
                        method: 'POST',
                        headers: ctx().getRequestHeaders(),
                        body: JSON.stringify({ avatar_url: c.avatar }),
                    });
                    if (!res.ok) throw new Error(res.statusText);
                    cards.push({ ...await res.json(), avatar: c.avatar });
                } catch {
                    failed++;
                }
            }));
        }
        dupes = findDupes(cards);
        say(`검사 완료: 중복 후보 ${dupes.length}묶음` + (failed ? ` (읽기 실패 ${failed}장)` : ''));
    } finally {
        scanning = false;
        render();
    }
}
async function removeCard(c) {
    const ok = await ctx().Popup.show.confirm('카드 삭제', '선택한 카드 파일을 삭제합니다. 되돌릴 수 없습니다. 채팅 파일은 남겨둡니다.');
    if (!ok) return;
    try {
        const { deleteCharacter } = await import('../../../../script.js');
        await deleteCharacter(c.avatar, { deleteChats: false });
    } catch (e) {
        console.error('[CharacterShelf]', e);
        say('삭제 실패: ' + e.message);
    }
    render();
}
function showDupes(main) {
    const start = button(dupes ? '다시 검사' : '중복 검사 시작', () => { start.disabled = true; scan(); }, 'cs-wide');
    start.disabled = scanning;
    main.append(el('div', 'cs-hint', '카드 내용을 비교합니다. 삭제 전에 버전과 대화 기록을 확인하세요.'), start);
    if (!dupes) return;
    const chars = new Map(ctx().characters.map(c => [c.avatar, c]));
    let shown = 0;
    for (const g of dupes) {
        const members = g.avatars.map(a => chars.get(a)).filter(Boolean);
        if (members.length < 2) continue;
        shown++;
        main.append(el('b', 'cs-hint', g.label));
        for (const c of members) {
            const row = el('div', 'cs-sugg');
            const img = el('img', 'cs-thumb');
            img.loading = 'lazy';
            img.src = ctx().getThumbnailUrl('avatar', c.avatar);
            const info = el('div', 'cs-sugg-info');
            const last = c.date_last_chat ? new Date(c.date_last_chat).toLocaleDateString() : '없음';
            info.append(el('b', '', c.name), el('small', '', `${c.avatar} · 버전 ${c.data?.character_version || '-'} · 최근 대화 ${last}`));
            row.append(img, info, button('열기', () => openCharacter(c.avatar)), button('삭제', () => removeCard(c)));
            main.append(row);
        }
    }
    if (!shown) main.append(el('div', 'cs-hint', '중복 카드가 없습니다.'));
}

// ── 백업 / 복원 ──
function backup() {
    const a = el('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(state(), null, 2)], { type: 'application/json' }));
    a.download = 'character-shelf-backup.json';
    dlg.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
export function parseBackup(text) {
    const data = JSON.parse(text);
    if (!Array.isArray(data?.folders) || typeof data.map !== 'object' || !data.map) throw new Error('백업 파일이 아닙니다.');
    const byId = new Map(data.folders.map(f => [f.id, f]));
    for (const f of data.folders) {
        if (typeof f.id !== 'string' || typeof f.name !== 'string' || SPECIAL.includes(f.id)) throw new Error('폴더 정보가 손상됐습니다.');
        const seen = new Set();
        for (let x = f; x; x = byId.get(x.parent)) {
            if (seen.has(x.id) || (x.parent && !byId.has(x.parent))) throw new Error('폴더 구조가 손상됐습니다.');
            seen.add(x.id);
        }
    }
    data.map = Object.fromEntries(Object.entries(data.map).filter(([, id]) => byId.has(id)));
    return data;
}
function restore() {
    const input = el('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.onchange = async () => {
        try {
            const data = parseBackup(await input.files[0].text());
            const ok = await ctx().Popup.show.confirm('복원', '현재 폴더 구성을 백업 내용으로 바꿉니다.');
            if (!ok) return;
            snapshot();
            ctx().extensionSettings[KEY] = data;
            save();
            render();
            say('복원했습니다.');
        } catch (e) {
            say('복원 실패: ' + e.message);
        }
    };
    input.click();
}

// ── 업데이트 ──
async function api(path, body) {
    const res = await fetch('/api/extensions/' + path, {
        method: body ? 'POST' : 'GET',
        headers: ctx().getRequestHeaders(),
        body: body && JSON.stringify(body),
    });
    if (!res.ok) throw new Error(await res.text() || res.statusText);
    return res.json();
}
async function checkUpdate(btn) {
    btn.disabled = true;
    say('업데이트 확인 중…');
    try {
        const me = (await api('discover')).find(x => x.name === 'third-party/' + DIR);
        const body = { extensionName: DIR, global: me?.type === 'global' };
        const v = await api('version', body);
        if (!v.currentCommitHash) return say('Git 주소로 설치한 경우에만 업데이트할 수 있습니다.');
        if (v.isUpToDate) return say('최신 버전입니다.');
        say('새 버전 설치 중…');
        await api('update', body);
        say('업데이트 완료! 새로고침합니다…');
        await ctx().saveSettingsDebounced();
        setTimeout(() => location.reload(), 2000);
    } catch (e) {
        console.error('[CharacterShelf]', e);
        say('업데이트 실패: ' + e.message.slice(0, 120));
    } finally {
        btn.disabled = false;
    }
}

function open() {
    if (!dlg) {
        dlg = el('dialog', 'cs-dialog');
        const head = el('div', 'cs-head');
        const search = el('input', 'cs-search text_pole');
        search.type = 'search';
        search.placeholder = '이름 · 태그 · 제작자 (전체 검색)';
        search.oninput = () => { query = search.value.trim(); render(); };
        const order = el('select', 'cs-sort');
        order.append(new Option('이름순', 'name'), new Option('최근 대화', 'recent'), new Option('최근 추가', 'added'));
        order.onchange = () => { sort = order.value; render(); };
        const update = button('🔄 업데이트 확인', () => checkUpdate(update));
        head.append(el('b', '', '캐릭터 서랍'), search, order, update, button('✕', () => dlg.close(), 'cs-close'));
        const body = el('div', 'cs-body');
        body.append(el('nav', 'cs-side'), el('div', 'cs-main'));
        const status = el('div', 'cs-status');
        status.setAttribute('role', 'status');
        dlg.append(head, el('div', 'cs-bar'), body, status);
        // ST의 "바깥 클릭 시 패널 닫기" 방지
        for (const t of ['click', 'mousedown', 'touchstart', 'pointerdown']) dlg.addEventListener(t, e => e.stopPropagation());
        document.body.append(dlg);
    }
    selecting = false;
    picked.clear();
    stackOpen = null;
    say('PC: 카드를 폴더로 드래그 · 모바일: 길게 눌러 선택');
    dlg.showModal();
    render();
}

function transfer(oldAvatar, newAvatar, keep) {
    const { map, folders } = state();
    if (!keep) for (const f of folders) if (f.cover === oldAvatar) f.cover = newAvatar;
    if (!map[oldAvatar]) return save();
    map[newAvatar] = map[oldAvatar];
    if (!keep) delete map[oldAvatar];
    save();
}

jQuery(() => {
    const { eventSource, eventTypes } = ctx();
    const add = (parentSel, node) => document.querySelector(parentSel)?.append(node);
    const bar = el('div', 'menu_button fa-solid fa-folder-tree');
    bar.id = 'cs_open';
    bar.title = '캐릭터 서랍';
    bar.onclick = open;
    add('#rm_button_bar', bar);
    const wand = el('div', 'list-group-item flex-container flexGap5 interactable');
    wand.tabIndex = 0;
    wand.append(el('div', 'fa-solid fa-folder-tree extensionsMenuExtensionButton'), el('span', '', '캐릭터 서랍'));
    wand.onclick = open;
    add('#extensionsMenu', wand);
    eventSource.on(eventTypes.CHARACTER_RENAMED, (a, b) => transfer(a, b));
    eventSource.on(eventTypes.CHARACTER_DUPLICATED, e => transfer(e.oldAvatar, e.newAvatar, true));
    eventSource.on(eventTypes.CHARACTER_DELETED, e => { delete state().map[e.character?.avatar]; save(); });
});
