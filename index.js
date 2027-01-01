const KEY = 'characterShelf';
const ctx = () => SillyTavern.getContext();
// 설치된 폴더 이름 (업데이트 API에 필요)
const DIR = decodeURIComponent(new URL('.', import.meta.url).pathname.split('/').filter(Boolean).pop());

let dlg, view = 'all', query = '', sort = 'name', selecting = false, undo = null;
const picked = new Set();
let stackOpen = null, dupes = null, scanning = false, analyzing = false, analyzed = false;
const details = new Map();      // avatar -> 전체 카드 내용
const excluded = new Set();     // 제안에서 체크를 해제한 항목
const collapsed = new Set();    // 섹션 보기에서 접은 폴더
const OLD_DAYS = 90;
const isOld = c => !c.date_last_chat || Date.now() - c.date_last_chat > OLD_DAYS * 864e5;
const stackKey = c => state().stacks[c.avatar]; // 사용자가 확인한 묶음만 겹침
const isFav = c => c.fav === true || c.fav === 'true';
const thumb = c => ctx().getThumbnailUrl('avatar', c.avatar);
const byAvatar = a => ctx().characters.find(c => c.avatar === a);
const SPECIAL = ['all', 'fav', 'none', 'old', 'dupe', 'auto'];

function state() {
    const s = ctx().extensionSettings;
    // folders: {id,name,parent,cover,image,color,memo}, map: avatar -> folderId, stacks: avatar -> stackId
    const d = s[KEY] ??= { folders: [], map: {} };
    d.stacks ??= {};
    d.memo ??= {};
    d.ignored ??= [];
    d.cols ??= 0;
    d.browse ??= 'tiles';
    return d;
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
function stackUp(avatars) {
    if (avatars.length < 2) return say('겹치려면 2명 이상 선택하세요.');
    snapshot();
    const { stacks } = state();
    const old = new Set(avatars.map(a => stacks[a]).filter(Boolean));
    const id = uid();
    for (const a of Object.keys(stacks)) if (old.has(stacks[a])) stacks[a] = id;
    for (const a of avatars) stacks[a] = id;
    state().stack = true;
    save();
    picked.clear();
    selecting = false;
    render();
    say(`${avatars.length}명을 alt로 겹쳤습니다.`);
}
function unstack(avatars) {
    snapshot();
    const { stacks } = state();
    for (const a of avatars) delete stacks[a];
    // 혼자 남은 묶음 정리
    for (const [a, id] of Object.entries(stacks)) if (Object.values(stacks).filter(x => x === id).length < 2) delete stacks[a];
    stackOpen = null;
    picked.clear();
    selecting = false;
    save();
    render();
}

async function setFav(c) {
    const fav = !isFav(c);
    try {
        const res = await fetch('/api/characters/merge-attributes', {
            method: 'POST',
            headers: ctx().getRequestHeaders(),
            body: JSON.stringify({ avatar: c.avatar, fav, data: { extensions: { fav } } }),
        });
        if (!res.ok) throw new Error(res.statusText);
        c.fav = fav;
        if (c.data) (c.data.extensions ??= {}).fav = fav;
        // 지금 선택된 캐릭터라면 ST 편집창의 별표도 맞춤 (나중에 덮어쓰지 않도록)
        if (ctx().characters[ctx().characterId]?.avatar === c.avatar) {
            jQuery('#fav_checkbox').val(String(fav));
            jQuery('#favorite_button').toggleClass('fav_on', fav).toggleClass('fav_off', !fav);
        }
        import('../../../../script.js').then(m => m.printCharactersDebounced?.()).catch(() => {});
        say(`${c.name}: 즐겨찾기 ${fav ? '추가' : '해제'}`);
        return true;
    } catch (e) {
        console.error('[CharacterShelf]', e);
        say('즐겨찾기 변경 실패: ' + e.message);
        return false;
    }
}

async function loadCards(list, progress) {
    let failed = 0;
    for (let i = 0; i < list.length; i += 5) {
        progress?.(i);
        await Promise.all(list.slice(i, i + 5).map(async c => {
            if (details.has(c.avatar)) return;
            try {
                const res = await fetch('/api/characters/get', {
                    method: 'POST',
                    headers: ctx().getRequestHeaders(),
                    body: JSON.stringify({ avatar_url: c.avatar }),
                });
                if (!res.ok) throw new Error(res.statusText);
                details.set(c.avatar, { ...await res.json(), avatar: c.avatar });
            } catch {
                failed++;
            }
        }));
    }
    return failed;
}

// ── 상세 창 ──
function closeSheet() {
    dlg.querySelector('.cs-sheet')?.remove();
    render();
}
function sheet(title) {
    dlg.querySelector('.cs-sheet')?.remove();
    const wrap = el('div', 'cs-sheet');
    const box = el('div', 'cs-box');
    const head = el('div', 'cs-box-head');
    head.append(el('b', '', title), button('✕', closeSheet));
    box.append(head);
    wrap.append(box);
    wrap.onclick = e => { if (e.target === wrap) closeSheet(); };
    dlg.append(wrap);
    return box;
}
function memoBox(value, onInput) {
    const t = el('textarea', 'cs-memo text_pole');
    t.rows = 3;
    t.placeholder = '메모 (자동 저장)';
    t.value = value ?? '';
    t.oninput = () => { onInput(t.value); save(); };
    return t;
}
function folderSelect(first, onPick) {
    const sel = el('select', 'cs-move');
    sel.append(new Option(first, ''), new Option('미분류', 'none'));
    const walk = (parent, depth) => children(parent).forEach(x => {
        sel.append(new Option('　'.repeat(depth) + x.name, x.id));
        walk(x.id, depth + 1);
    });
    walk(null, 0);
    sel.append(new Option('＋ 새 폴더', 'new'));
    sel.onchange = () => onPick(sel.value, sel);
    return sel;
}
async function showDetail(c) {
    const box = sheet(c.name);
    const img = el('img', 'cs-big');
    img.src = '/characters/' + encodeURIComponent(c.avatar);
    img.onerror = () => { img.onerror = null; img.src = thumb(c); };
    const actions = el('div', 'cs-row');
    const star = button(isFav(c) ? '★ 즐겨찾기 해제' : '☆ 즐겨찾기', async () => {
        star.disabled = true;
        await setFav(c);
        star.disabled = false;
        star.textContent = isFav(c) ? '★ 즐겨찾기 해제' : '☆ 즐겨찾기';
    });
    actions.append(button('💬 대화 열기', () => openCharacter(c.avatar)), star,
        folderSelect(folder(state().map[c.avatar])?.name ?? '폴더 지정…', async v => {
            if (!v) return;
            if (v === 'new') {
                const name = await ask('새 폴더 이름');
                if (!name) return;
                snapshot();
                state().map[c.avatar] = addFolder(name).id;
                save();
            } else move([c.avatar], v === 'none' ? null : v);
        }));
    if (state().stacks[c.avatar]) actions.append(button('겹침에서 빼기', () => { unstack([c.avatar]); closeSheet(); }));
    const info = el('div', 'cs-info', '불러오는 중…');
    box.append(img, actions, memoBox(state().memo[c.avatar], v => v ? state().memo[c.avatar] = v : delete state().memo[c.avatar]), info);
    await loadCards([c]);
    const full = details.get(c.avatar) ?? c;
    const data = full.data ?? {};
    info.textContent = '';
    for (const [label, value] of [
        ['제작자', data.creator], ['버전', data.character_version], ['태그', (data.tags ?? []).join(', ')],
        ['월드북', data.extensions?.world || data.character_book?.name], ['파일', c.avatar],
        ['제작자 노트', data.creator_notes], ['설명', data.description || full.description], ['첫 메시지', data.first_mes || full.first_mes],
    ]) {
        if (!value) continue;
        const d = el('details');
        d.open = String(value).length < 120;
        d.append(el('summary', '', label), el('p', '', String(value)));
        info.append(d);
    }
}
async function shrink(file) {
    const bmp = await createImageBitmap(file);
    const cv = document.createElement('canvas');
    cv.width = 240;
    cv.height = 360;
    const k = Math.max(cv.width / bmp.width, cv.height / bmp.height);
    cv.getContext('2d').drawImage(bmp, (cv.width - bmp.width * k) / 2, (cv.height - bmp.height * k) / 2, bmp.width * k, bmp.height * k);
    return cv.toDataURL('image/jpeg', 0.82);
}
const coverSrc = f => f.image || (f.cover && byAvatar(f.cover) ? thumb(byAvatar(f.cover)) : '');
function folderSheet(f) {
    const box = sheet(`${f.name} · 이미지와 메모`);
    const set = (image, cover) => { snapshot(); f.image = image; f.cover = cover; save(); closeSheet(); };
    const file = el('input');
    file.type = 'file';
    file.accept = 'image/*';
    file.hidden = true;
    file.onchange = async () => {
        try { set(await shrink(file.files[0]), undefined); } catch (e) { say('이미지를 읽지 못했습니다.'); }
    };
    const row = el('div', 'cs-row');
    row.append(button('📷 내 사진 올리기', () => file.click()), button('이미지 지우기', () => set(undefined, undefined)), file);
    const picks = el('div', 'cs-picks');
    const ids = new Set(idsUnder(f.id));
    for (const c of ctx().characters.filter(c => ids.has(state().map[c.avatar]))) {
        const img = el('img');
        img.loading = 'lazy';
        img.src = thumb(c);
        img.title = c.name;
        img.onclick = () => set(undefined, c.avatar);
        picks.append(img);
    }
    box.append(row, el('small', '', picks.children.length ? '또는 폴더 안 캐릭터 사진 고르기' : '폴더에 캐릭터를 넣으면 프로필 사진도 고를 수 있어요.'),
        picks, memoBox(f.memo, v => f.memo = v));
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
export function suggest(cards) {
    const groups = new Map();
    const add = (kind, key, name, why, avatar) => {
        if (!key) return;
        const k = kind + '|' + key.toLowerCase();
        if (!groups.has(k)) groups.set(k, { kind, name, why, avatars: new Set() });
        groups.get(k).avatars.add(avatar);
    };
    const parent = new Map(cards.map(c => [c.avatar, c.avatar]));
    const root = a => parent.get(a) === a ? a : root(parent.get(a));
    const lore = new Map();
    const tags = new Map();
    for (const c of cards) {
        const d = c.data ?? {};
        const creator = String(d.creator ?? '').trim();
        const base = baseName(c.name) || c.name;
        // 제작자가 서로 다르면 이름이 같아도 alt로 제안하지 않음
        add('alt', `${base}|${creator}`, base, creator ? '이름·제작자가 같음' : '이름만 같음 (제작자 정보 없음) · 꼭 확인하세요', c.avatar);
        add('제작자', creator, creator, '제작자가 같음', c.avatar);
        const world = d.extensions?.world;
        add('세계관', world, world, '같은 월드북에 연결됨', c.avatar);
        const book = d.character_book?.name?.trim();
        if (book && book !== c.name) add('세계관', 'book:' + book, book, '내장 로어북 이름이 같음', c.avatar);
        for (const e of d.character_book?.entries ?? []) {
            const text = String(e.content ?? '').replace(/\s+/g, ' ').trim();
            if (text.length < 80) continue;
            if (!lore.has(text)) lore.set(text, c.avatar);
            else parent.set(root(c.avatar), root(lore.get(text)));
        }
        for (const t of d.tags ?? []) {
            if (!tags.has(t)) tags.set(t, new Set());
            tags.get(t).add(c.avatar);
        }
    }
    for (const c of cards) {
        const r = root(c.avatar);
        add('세계관', 'lore:' + r, cards.find(x => x.avatar === r).name + ' 세계관', '로어북 설정 내용을 공유함', c.avatar);
    }
    // 너무 흔한 태그(9명 이상)는 근거로 쓰지 않음
    for (const [t, set] of tags) if (set.size <= 8) for (const a of set) add('태그', t, t, '같은 태그 (약한 근거)', a);
    const order = ['alt', '세계관', '제작자', '태그'];
    const seen = new Set();
    return [...groups.values()]
        .map(g => ({ ...g, avatars: [...g.avatars] }))
        .filter(g => g.avatars.length > 1)
        .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || b.avatars.length - a.avatars.length)
        .filter(g => {
            const k = (g.kind === 'alt' ? 'alt:' : 'folder:') + [...g.avatars].sort().join();
            return !seen.has(k) && seen.add(k);
        });
}
const suggKey = g => `${g.kind}|${g.name}|${[...g.avatars].sort().join()}`;
async function analyze() {
    if (analyzing) return;
    analyzing = true;
    try {
        const failed = await loadCards([...ctx().characters], i => say(`카드 분석 중… ${i}/${ctx().characters.length}`));
        say('분석 완료' + (failed ? ` (읽기 실패 ${failed}장)` : ''));
        analyzed = true;
    } finally {
        analyzing = false;
        render();
    }
}
function showSuggestions(main) {
    if (!analyzed) {
        main.append(el('div', 'cs-hint', '카드를 분석하고 있습니다…'));
        return void analyze();
    }
    const { map, stacks, ignored } = state();
    const cards = ctx().characters.map(c => details.get(c.avatar) ?? c);
    const list = suggest(cards).filter(g => !ignored.includes(suggKey(g)) && (g.kind === 'alt'
        ? !g.avatars.every(a => stacks[a] && stacks[a] === stacks[g.avatars[0]])
        : g.avatars.some(a => !map[a])));
    main.append(el('div', 'cs-hint', list.length ? '사진을 누르면 상세 정보가 열립니다. 아닌 캐릭터는 체크를 끄세요.' : '제안할 묶음이 없습니다.'));
    if (ignored.length) main.append(button(`숨긴 제안 ${ignored.length}개 다시 보기`, () => { state().ignored = []; save(); render(); }, 'cs-wide'));
    for (const g of list) {
        const key = suggKey(g);
        const row = el('div', 'cs-group');
        const picks = el('div', 'cs-picks');
        const checked = () => g.avatars.filter(a => !excluded.has(key + a));
        for (const a of g.avatars) {
            const c = byAvatar(a);
            if (!c) continue;
            const item = el('div', 'cs-pick');
            const img = el('img');
            img.loading = 'lazy';
            img.src = thumb(c);
            img.onclick = () => showDetail(c);
            const label = el('label');
            const box = el('input');
            box.type = 'checkbox';
            box.checked = !excluded.has(key + a);
            box.onchange = () => box.checked ? excluded.delete(key + a) : excluded.add(key + a);
            label.append(box, el('span', '', c.name));
            item.append(img, label);
            picks.append(item);
        }
        const actions = el('div', 'cs-row');
        if (g.kind === 'alt') actions.append(button('🗂 alt로 겹치기', () => stackUp(checked())));
        actions.append(button('📁 폴더로 묶기', async () => {
            const ids = checked();
            if (ids.length < 2) return say('2명 이상 체크하세요.');
            const name = await ask('폴더 이름', g.name);
            if (!name) return;
            snapshot();
            const f = state().folders.find(x => x.name.toLowerCase() === name.toLowerCase()) ?? addFolder(name);
            for (const a of ids) state().map[a] ??= f.id;
            save();
            render();
        }), button('아니에요', () => { snapshot(); state().ignored.push(key); save(); render(); }));
        row.append(el('b', '', `${g.kind} · ${g.name} (${g.avatars.length})`), el('small', '', g.why), picks, actions);
        main.append(row);
    }
}

// ── 목록 ──
function visible() {
    const q = query.toLowerCase();
    const { map } = state();
    const scope = folder(view) ? new Set(idsUnder(view)) : null;
    const list = ctx().characters.filter(c => {
        if (q) return [c.name, c.data?.creator, c.data?.character_version, state().memo[c.avatar], ...(c.data?.tags ?? [])].join(' ').toLowerCase().includes(q);
        if (view === 'none') return !map[c.avatar];
        if (view === 'fav') return isFav(c);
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
    dlg.querySelector('.cs-sheet')?.remove();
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
    img.src = thumb(c);
    const art = el('div', 'cs-art');
    const corner = (text, cls, title, fn) => {
        const b = el('button', 'cs-corner ' + cls, text);
        b.type = 'button';
        b.title = title;
        b.onpointerdown = e => e.stopPropagation();
        b.onkeydown = e => e.stopPropagation();
        b.onclick = e => { e.stopPropagation(); fn(); };
        return b;
    };
    art.append(img,
        corner(isFav(c) ? '★' : '☆', 'cs-star' + (isFav(c) ? ' on' : ''), '즐겨찾기', async () => { if (await setFav(c)) render(); }),
        corner(state().memo[c.avatar] ? '📝' : 'ⓘ', 'cs-more', '상세 정보와 메모', () => showDetail(c)));
    n.append(art, el('span', 'cs-name', c.name));
    const where = view === 'all' && state().browse === 'flat' && folder(state().map[c.avatar]);
    if (where) n.append(el('small', '', '📁 ' + where.name));
    else if (c.data?.character_version) n.append(el('small', '', c.data.character_version));
    n.title = c.name;
    if (group.length > 1) art.append(el('b', 'cs-count', String(group.length)));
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
    if (f && coverSrc(f)) {
        const img = el('img', 'cs-cover');
        img.src = coverSrc(f);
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
        navItem('★ 즐겨찾기', 'fav', chars.filter(isFav).length, 0, false),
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
        bar.append(folderSelect(`${picked.size}명 이동…`, (v, sel) => {
            if (!v) return;
            if (!picked.size) { sel.value = ''; return say('캐릭터를 먼저 선택하세요.'); }
            if (v === 'new') return newFolder();
            move([...picked], v === 'none' ? null : v);
        }),
        button('🗂 alt로 겹치기', () => stackUp([...picked])),
        button('겹침 풀기', () => unstack([...picked])),
        button('모두 선택', () => { visible().forEach(c => picked.add(c.avatar)); render(); }),
        button('취소', () => { selecting = false; picked.clear(); render(); }));
        return;
    }
    const choice = (title, options, value, onPick) => {
        const s = el('select');
        s.title = title;
        for (const [label, v] of options) s.append(new Option(label, v));
        s.value = value;
        s.onchange = () => { onPick(s.value); save(); render(); };
        return s;
    };
    if (stackOpen) bar.append(button('← 겹치기로', () => { stackOpen = null; render(); }));
    if (view === 'all' || f) bar.append(choice('보기 방식', [['폴더+캐릭터', 'tiles'], ['폴더별 펼침', 'sections'], ['캐릭터만', 'flat']], state().browse, v => state().browse = v));
    bar.append(
        choice('한 줄 카드 수', [['열 자동', 0], ...[2, 3, 4, 5, 6].map(n => [n + '열', n])], state().cols, v => state().cols = Number(v)),
        button('☑ 선택', () => { selecting = true; render(); }),
        button(state().stack ? '🗂 겹침 ✓' : '🗂 겹침', () => { state().stack = !state().stack; stackOpen = null; save(); render(); }),
        button('🎲 랜덤', () => { const l = visible(); if (l.length) openCharacter(l[Math.floor(Math.random() * l.length)].avatar); }));
    if (undo) bar.append(button('↩ 되돌리기', () => {
        ctx().extensionSettings[KEY] = JSON.parse(undo);
        undo = null;
        if (!SPECIAL.includes(view) && !folder(view)) view = 'all';
        save();
        render();
    }));
    if (f) {
        const color = el('input', 'cs-color');
        color.type = 'color';
        color.title = '폴더 색상';
        color.value = f.color || '#e18a24';
        color.onchange = () => { snapshot(); f.color = color.value; save(); render(); };
        bar.append(
            button('🖼 이미지·메모', () => folderSheet(f)),
            color,
            button('＋ 하위', () => newFolder(f.id)),
            button('✏ 이름', () => renameFolder(f)),
            button('🗑 삭제', () => deleteFolder(f)));
    }
    if (view === 'all') bar.append(button('💾 백업', backup), button('📥 복원', restore));
    const update = button('🔄 업데이트', () => checkUpdate(update));
    bar.append(update);
}
function cardsFor(list) {
    if (!state().stack || stackOpen) return list.map(c => card(c));
    const by = new Map();
    for (const c of list) {
        const k = stackKey(c) ?? c.avatar;
        by.has(k) ? by.get(k).push(c) : by.set(k, [c]);
    }
    return [...by.values()].map(g => card(g[0], g));
}
function countUnder(id) {
    const ids = new Set(idsUnder(id));
    return ctx().characters.filter(c => ids.has(state().map[c.avatar])).length;
}
function folderTile(f) {
    const n = el('div', 'cs-card cs-folder');
    n.tabIndex = 0;
    if (f.color) n.style.setProperty('--folder', f.color);
    const art = el('div', 'cs-art');
    const src = coverSrc(f);
    if (src) {
        const img = el('img');
        img.src = src;
        art.append(img);
    } else art.append(el('i', '', '📁'));
    art.append(el('b', 'cs-count', String(countUnder(f.id))));
    n.append(art, el('span', 'cs-name', '📁 ' + f.name));
    if (f.memo) n.append(el('small', '', f.memo));
    n.onclick = () => { view = f.id; render(); };
    n.onkeydown = e => { if (e.key === 'Enter') n.click(); };
    n.ondragover = e => e.preventDefault();
    n.ondrop = e => { e.preventDefault(); const raw = e.dataTransfer.getData('text/cs'); if (raw) move(JSON.parse(raw), f.id); };
    return n;
}
function render() {
    if (!dlg?.open) return;
    const main = dlg.querySelector('.cs-main');
    const top = main.scrollTop;
    const { cols, browse, map } = state();
    main.classList.toggle('fixed', cols > 0);
    main.style.setProperty('--cols', cols || 3);
    renderNav();
    renderBar();
    main.replaceChildren();
    if (view === 'auto' && !query) return showSuggestions(main);
    if (view === 'dupe' && !query) return showDupes(main);
    let list = visible();
    if (stackOpen) list = list.filter(c => stackKey(c) === stackOpen);
    const f = folder(view);
    const grouped = !query && !stackOpen && browse !== 'flat' && (view === 'all' || f);
    if (f?.memo && !query) main.append(el('div', 'cs-hint', '📝 ' + f.memo));
    if (!grouped) {
        main.append(...cardsFor(list));
    } else if (browse === 'tiles') {
        main.append(...children(f ? f.id : null).map(folderTile));
        main.append(...cardsFor(list.filter(c => f ? map[c.avatar] === f.id : !folder(map[c.avatar]))));
    } else {
        const section = (id, title, items, depth) => {
            const closed = collapsed.has(id);
            const h = button(`${closed ? '▸' : '▾'} ${title} (${items.length})`, () => { closed ? collapsed.delete(id) : collapsed.add(id); render(); }, 'cs-wide cs-section');
            h.style.setProperty('--depth', depth);
            main.append(h);
            if (!closed) main.append(...cardsFor(items));
        };
        const walk = (x, depth) => {
            section(x.id, '📁 ' + x.name, list.filter(c => map[c.avatar] === x.id), depth);
            if (!collapsed.has(x.id)) children(x.id).forEach(y => walk(y, depth + 1));
        };
        if (f) walk(f, 0);
        else {
            children(null).forEach(x => walk(x, 0));
            section('none', '미분류', list.filter(c => !folder(map[c.avatar])), 0);
        }
    }
    if (!main.children.length) main.append(el('div', 'cs-hint', '표시할 캐릭터가 없습니다.'));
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
    try {
        details.clear();
        const failed = await loadCards(list, i => say(`카드 읽는 중… ${i}/${list.length}`));
        dupes = findDupes(list.map(c => details.get(c.avatar)).filter(Boolean));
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
            img.src = thumb(c);
            img.onclick = () => showDetail(c);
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
        head.append(el('b', 'cs-title', '캐릭터 서랍'), search, order, button('✕', () => dlg.close(), 'cs-close'));
        const body = el('div', 'cs-body');
        body.append(el('nav', 'cs-side'), el('div', 'cs-main'));
        const status = el('div', 'cs-status');
        status.setAttribute('role', 'status');
        dlg.append(head, el('div', 'cs-bar'), body, status);
        // ST의 "바깥 클릭 시 패널 닫기" 방지
        for (const t of ['click', 'mousedown', 'touchstart', 'pointerdown']) dlg.addEventListener(t, e => e.stopPropagation());
        // 뒤로가기/ESC는 상세 창부터 닫음
        dlg.addEventListener('cancel', e => { if (dlg.querySelector('.cs-sheet')) { e.preventDefault(); closeSheet(); } });
        document.body.append(dlg);
    }
    selecting = false;
    picked.clear();
    stackOpen = null;
    details.clear();
    analyzed = false;
    dlg.querySelector('.cs-sheet')?.remove();
    say('PC: 카드를 폴더로 드래그 · 모바일: 길게 눌러 선택');
    dlg.showModal();
    render();
}

function transfer(oldAvatar, newAvatar, keep) {
    const { map, folders, memo, stacks } = state();
    if (!keep) for (const f of folders) if (f.cover === oldAvatar) f.cover = newAvatar;
    for (const store of keep ? [map, memo] : [map, memo, stacks]) {
        if (!store[oldAvatar]) continue;
        store[newAvatar] = store[oldAvatar];
        if (!keep) delete store[oldAvatar];
    }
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
    eventSource.on(eventTypes.CHARACTER_DELETED, e => { const s = state(); for (const store of [s.map, s.memo, s.stacks]) delete store[e.character?.avatar]; save(); });
});
