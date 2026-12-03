import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { supabase } from './lib/supabase.js'
import { gameIcon } from './lib/icons.js'
import { AVATARS } from './lib/avatars.js'

// Mapa id -> igrač, da Avatar svuda može da pronađe izabranu sličicu.
const PlayersCtx = createContext(new Map())
import { fmt, fmtTime, isTimed, maxOf, norm, parseScore, showScore, splitShare } from './lib/parse.js'
import { bestByGame, pct, perf, rankDay, rankGame, strengths } from './lib/ranking.js'

// Skup id-jeva vremenskih igrica (manje je bolje), za prikaz i poredak.
const TimedCtx = createContext(new Set())

const SESSION_KEY = 'leaderboard-session'

const ERRORS = {
  bad_pin: 'Pogrešan PIN.',
  locked: 'Previše pogrešnih pokušaja. Probaj ponovo za 5 minuta.',
  unknown_player: 'Igrač ne postoji.',
  nothing: 'Nema prethodne vrijednosti za vraćanje.',
}

const NO_HISTORY =
  'Poništavanje još nije uključeno u bazi: pokreni supabase/history.sql u Supabase SQL Editoru.'

const toISO = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const today = () => toISO(new Date())
const shiftDay = (iso, delta) => {
  const [y, m, d] = iso.split('-').map(Number)
  return toISO(new Date(y, m - 1, d + delta))
}
const prettyDay = (iso) => {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString('sr-Latn', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  })
}

// "3. 12."
const shortDay = (iso) => {
  const [, m, d] = iso.split('-').map(Number)
  return `${d}. ${m}.`
}
// " (juče)" i slično, za dane tik uz današnji.
const dayNote = (iso) => {
  const t = today()
  return iso === shiftDay(t, -1) ? ' (juče)' : iso === shiftDay(t, 1) ? ' (sutra)' : ''
}
const prettyTime = (ts) =>
  new Date(ts).toLocaleString('sr-Latn', {
    day: 'numeric',
    month: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })

function loadSession() {
  try {
    return JSON.parse(localStorage.getItem(SESSION_KEY)) || null
  } catch {
    return null
  }
}

export default function App() {
  if (!supabase) return <Setup />
  return <Tracker />
}

function Setup() {
  return (
    <main className="wrap">
      <h1>Leaderboard</h1>
      <div className="panel">
        <p>
          Aplikacija još nije povezana sa bazom. Napravi <code>.env</code> fajl po uzoru na{' '}
          <code>.env.example</code> i upiši <code>VITE_SUPABASE_URL</code> i{' '}
          <code>VITE_SUPABASE_ANON_KEY</code>. Koraci su u <code>README.md</code>.
        </p>
      </div>
    </main>
  )
}

function Tracker() {
  const [players, setPlayers] = useState([])
  const [games, setGames] = useState([])
  const [scores, setScores] = useState([])
  const [day, setDay] = useState(today)
  const [view, setView] = useState('all') // 'all' ili id igrice
  const [session, setSession] = useState(loadSession)
  const [selected, setSelected] = useState(null) // { playerId, gameId }
  const [draft, setDraft] = useState(null) // rezultat koji se uređuje u formi
  const [loadError, setLoadError] = useState('')
  const [page, setPage] = useState('board') // 'board' ili 'profiles'
  const [allScores, setAllScores] = useState(null) // svi rezultati, za profile i rekorde
  const [focus, setFocus] = useState(null) // igrač istaknut na profilima
  const [canUndo, setCanUndo] = useState(false) // postoji li u bazi istorija izmjena
  const [lastChange, setLastChange] = useState(null) // posljednja izmjena izabranog rezultata
  const [notice, setNotice] = useState(null) // { text, undo } poslije brisanja
  const [confirm, setConfirm] = useState(null) // { run } čeka potvrdu za dan koji nije današnji
  const [statsPick, setStatsPick] = useState('') // igrač izabran za popupe sa statistikom
  const [popup, setPopup] = useState(null) // 'day' | 'week'
  const dayRef = useRef(day)
  dayRef.current = day

  // Svi rezultati (bez share teksta), učitani u stranicama od po 1000 redova.
  const loadAllScores = useCallback(async () => {
    const rows = []
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabase
        .from('scores')
        .select('player_id,game_id,day,score,max_score')
        .order('day')
        .order('player_id')
        .order('game_id')
        .range(from, from + 999)
      if (error) return setLoadError(error.message)
      rows.push(...data)
      if (data.length < 1000) break
    }
    setAllScores(rows)
  }, [])

  const loadPlayers = useCallback(async () => {
    let { data, error } = await supabase.from('players').select('id,name,avatar').order('name')
    // Kolona avatar ne postoji dok se ne pokrene supabase/avatars.sql; do tada bez avatara.
    if (error && error.code === '42703') {
      ;({ data, error } = await supabase.from('players').select('id,name').order('name'))
    }
    if (error) setLoadError(error.message)
    else setPlayers(data)
  }, [])

  const loadGames = useCallback(async () => {
    const { data, error } = await supabase
      .from('games')
      .select('id,name,default_max')
      .order('created_at')
    if (error) setLoadError(error.message)
    else setGames(data)
  }, [])

  const loadScores = useCallback(async () => {
    const wanted = dayRef.current
    const { data, error } = await supabase
      .from('scores')
      .select('player_id,game_id,day,score,max_score,raw_text')
      .eq('day', wanted)
    if (error) setLoadError(error.message)
    else if (wanted === dayRef.current) setScores(data)
  }, [])

  // Istorija postoji tek kad se pokrene supabase/history.sql; do tada se poništavanje ne nudi.
  useEffect(() => {
    supabase
      .from('scores_history')
      .select('id')
      .limit(1)
      .then(({ error }) => setCanUndo(!error))
  }, [])

  useEffect(() => {
    loadPlayers()
    loadGames()
    loadAllScores()
    const channel = supabase
      .channel('leaderboard')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'scores' }, () => {
        loadScores()
        loadAllScores()
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'games' }, loadGames)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'players' }, loadPlayers)
      .subscribe()
    return () => {
      supabase.removeChannel(channel)
    }
  }, [loadPlayers, loadGames, loadScores, loadAllScores])

  const openProfile = (playerId) => {
    setFocus(playerId)
    setPage('profiles')
  }

  useEffect(() => {
    setScores([])
    setSelected(null)
    setDraft(null)
    setNotice(null)
    loadScores()
  }, [day, loadScores])

  // Posljednja izmjena sopstvenog izabranog rezultata, da se može vratiti prethodna vrijednost.
  useEffect(() => {
    setLastChange(null)
    if (!canUndo || !selected || selected.playerId !== session?.id) return
    let live = true
    supabase
      .from('scores_history')
      .select('op,score,max_score,changed_at')
      .eq('player_id', selected.playerId)
      .eq('game_id', selected.gameId)
      .eq('day', day)
      .order('id', { ascending: false })
      .limit(1)
      .then(({ data }) => {
        if (live) setLastChange(data?.[0] || null)
      })
    return () => {
      live = false
    }
  }, [canUndo, selected, day, scores, session?.id])

  const saveSession = (s) => {
    setSession(s)
    if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s))
    else localStorage.removeItem(SESSION_KEY)
  }

  // Zajednička obrada odgovora funkcija koje provjeravaju PIN.
  const callRpc = async (fn, args) => {
    const { data, error } = await supabase.rpc(fn, {
      p_player: session.id,
      p_pin: session.pin,
      ...args,
    })
    if (error) return error.message
    if (data !== 'ok') {
      if (data === 'bad_pin' || data === 'unknown_player') saveSession(null)
      return ERRORS[data] || 'Greška.'
    }
    return null
  }

  const playerMap = useMemo(() => new Map(players.map((p) => [p.id, p])), [players])
  const playerName = (id) => playerMap.get(id)?.name || '?'
  const gameById = useMemo(() => new Map(games.map((g) => [g.id, g])), [games])
  // Popupi sa statistikom: izabrani igrač, inače prijavljeni, inače prvi na listi.
  const statsPlayer = playerMap.get(statsPick) || playerMap.get(session?.id) || players[0] || null

  const playedGames = games.filter((g) => scores.some((s) => s.game_id === g.id))
  const activeView = view === 'all' || gameById.has(view) ? view : 'all'
  const selectedEntry =
    selected &&
    scores.find((s) => s.player_id === selected.playerId && s.game_id === selected.gameId)

  // Isticanje rezultata: 'record' = najbolji ikada u toj igrici, 'best' = najbolji tog dana.
  const timed = useMemo(() => new Set(games.filter(isTimed).map((g) => g.id)), [games])
  const dayBest = useMemo(() => bestByGame(scores, timed), [scores, timed])
  const records = useMemo(() => bestByGame(allScores || [], timed), [allScores, timed])
  const markOf = (entry) => {
    const p = perf(entry, timed)
    const hits = (map) => map.has(entry.game_id) && p >= map.get(entry.game_id) - 1e-9
    return hits(records) ? 'record' : hits(dayBest) ? 'best' : ''
  }

  // Popunjenost pločice rezultata (0-100): dio maksimuma igrice, a za vremenske igrice
  // odnos prema najbržem tog dana (jedini rezultat dana je pun).
  const fillOf = (entry) => {
    if (!timed.has(entry.game_id)) return pct(entry)
    const best = dayBest.get(entry.game_id)
    return best ? (perf(entry, timed) / best) * 100 : 100
  }

  // Izmjena rezultata za dan koji nije današnji traži potvrdu.
  const guard = (run) => (day === today() ? run() : setConfirm({ run }))

  // Poništava posljednju izmjenu za svaki par { game_id, day }. Vraća tekst greške ili null.
  const undo = async (items) => {
    let failed = null
    for (const it of items) {
      const err = await callRpc('undo_score', { p_game: it.game_id, p_day: it.day })
      if (err) failed = /undo_score|schema cache/i.test(err) ? NO_HISTORY : err
    }
    loadScores()
    loadAllScores()
    return failed
  }

  const removeScore = (entry) =>
    guard(async () => {
      const err = await callRpc('delete_score', { p_game: entry.game_id, p_day: entry.day })
      if (err) return setLoadError(err)
      setSelected(null)
      setNotice({
        text: `Obrisano: ${gameById.get(entry.game_id)?.name ?? ''} ${showScore(
          entry.score,
          entry.max_score,
          timed.has(entry.game_id),
        )}`,
        undo: [{ game_id: entry.game_id, day: entry.day }],
      })
      loadScores()
      loadAllScores()
    })

  const restorePrevious = (entry) =>
    guard(async () => {
      const err = await undo([{ game_id: entry.game_id, day: entry.day }])
      if (err) setLoadError(err)
    })

  const undoNotice = async () => {
    const err = await undo(notice.undo)
    if (err) setLoadError(err)
    setNotice(err ? null : { text: 'Poništeno.' })
  }

  return (
    <PlayersCtx.Provider value={playerMap}>
    <TimedCtx.Provider value={timed}>
      <header className="top">
        <div className="top-in">
          <div className="brand">
            <span className="kicker">Dnevne igrice</span>
            <h1>Leaderboard</h1>
          </div>
          {session && (
            <div className="who">
              <button className="chip" onClick={() => openProfile(session.id)}>
                <Avatar id={session.id} name={session.name} />
                {session.name}
              </button>
              <button className="link" onClick={() => saveSession(null)}>
                Odjava
              </button>
            </div>
          )}
        </div>
      </header>
    <main className="wrap">

      <nav className="pages">
        <button className={page === 'board' ? 'on' : ''} onClick={() => setPage('board')}>
          Dnevni poredak
        </button>
        <button
          className={page === 'profiles' ? 'on' : ''}
          onClick={() => {
            setFocus(session?.id || null)
            setPage('profiles')
          }}
        >
          Profili
        </button>
      </nav>

      {loadError && (
        <p className="error" role="alert">
          {loadError}{' '}
          <button className="link" onClick={() => setLoadError('')}>
            zatvori
          </button>
        </p>
      )}

      {page === 'profiles' ? (
        <Profiles
          players={players}
          games={games}
          allScores={allScores}
          me={session?.id}
          focus={focus}
          callRpc={callRpc}
          onChanged={loadPlayers}
        />
      ) : (
        <>
      <section className="daynav">
        <button onClick={() => setDay(shiftDay(day, -1))} aria-label="Prethodni dan">
          ←
        </button>
        <input type="date" value={day} onChange={(e) => e.target.value && setDay(e.target.value)} />
        <button onClick={() => setDay(shiftDay(day, 1))} aria-label="Sljedeći dan">
          →
        </button>
        {day !== today() && <button onClick={() => setDay(today())}>Danas</button>}
        <span className="muted daylabel">{prettyDay(day)}</span>
      </section>

      <nav className="tabs">
        <button className={activeView === 'all' ? 'on' : ''} onClick={() => setView('all')}>
          Ukupno
        </button>
        {games.map((g) => (
          <button
            key={g.id}
            className={activeView === g.id ? 'on' : ''}
            onClick={() => setView(g.id)}
          >
            <GameLabel name={g.name} />
          </button>
        ))}
      </nav>

      {activeView === 'all' ? (
        <TotalTable
          rows={rankDay(scores, timed)}
          games={playedGames}
          playerName={playerName}
          me={session?.id}
          selected={selected}
          onSelect={setSelected}
          onPlayer={openProfile}
          markOf={markOf}
          fillOf={fillOf}
        />
      ) : (
        <GameTable
          rows={rankGame(scores, activeView, timed)}
          markOf={markOf}
          fillOf={fillOf}
          playerName={playerName}
          me={session?.id}
          selected={selected}
          onSelect={setSelected}
          onPlayer={openProfile}
        />
      )}

      {statsPlayer && allScores && (
        <section className="row stats">
          <span className="muted">Statistika igrača</span>
          <select
            aria-label="Igrač"
            value={statsPlayer.id}
            onChange={(e) => setStatsPick(e.target.value)}
          >
            {players.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <button onClick={() => setPopup('day')}>Danas i juče</button>
          <button onClick={() => setPopup('week')}>Zadnjih 7 dana</button>
        </section>
      )}
      {statsPlayer && popup === 'day' && (
        <DayCompare
          player={statsPlayer}
          games={games}
          allScores={allScores}
          onClose={() => setPopup(null)}
        />
      )}
      {statsPlayer && popup === 'week' && (
        <WeekAverage
          player={statsPlayer}
          games={games}
          allScores={allScores}
          onClose={() => setPopup(null)}
        />
      )}

      {selectedEntry && (
        <section className="panel">
          <div className="row between">
            <strong>
              {playerName(selectedEntry.player_id)} · {gameById.get(selectedEntry.game_id)?.name}
            </strong>
            <button className="link" onClick={() => setSelected(null)}>
              zatvori
            </button>
          </div>
          <p>
            {timed.has(selectedEntry.game_id)
              ? fmtTime(selectedEntry.score)
              : `${showScore(selectedEntry.score, selectedEntry.max_score)} (${fmt(pct(selectedEntry))}%)`}
            {markOf(selectedEntry) && (
              <em className={`tag ${markOf(selectedEntry)}`}>{MARKS[markOf(selectedEntry)]}</em>
            )}
          </p>
          {selectedEntry.raw_text ? (
            <pre className="raw">{selectedEntry.raw_text}</pre>
          ) : (
            <p className="muted">Ručni unos, bez share teksta.</p>
          )}
          {session?.id === selectedEntry.player_id ? (
            <>
              {lastChange && lastChange.op !== 'insert' && (
                <p className="muted">
                  Prethodna vrijednost:{' '}
                  <strong>
                    {showScore(
                      lastChange.score,
                      lastChange.max_score,
                      timed.has(selectedEntry.game_id),
                    )}
                  </strong>{' '}
                  ({lastChange.op === 'delete' ? 'obrisana' : 'zamijenjena'}{' '}
                  {prettyTime(lastChange.changed_at)})
                </p>
              )}
              <div className="row">
                <button onClick={() => setDraft({ ...selectedEntry })}>Izmijeni</button>
                {lastChange && lastChange.op !== 'insert' && (
                  <button onClick={() => restorePrevious(selectedEntry)}>
                    Vrati prethodnu vrijednost
                  </button>
                )}
                <button className="danger" onClick={() => removeScore(selectedEntry)}>
                  Obriši
                </button>
              </div>
            </>
          ) : (
            <p className="muted">🔒 Tuđi rezultat, samo za čitanje.</p>
          )}
        </section>
      )}

      {notice && (
        <p className="ok" role="status">
          {notice.text}{' '}
          {notice.undo && canUndo && (
            <>
              <button className="link" onClick={undoNotice}>
                Poništi
              </button>{' '}
            </>
          )}
          <button className="link" onClick={() => setNotice(null)}>
            zatvori
          </button>
        </p>
      )}

      {confirm && (
        <Modal title="Ovo nije današnji dan" onClose={() => setConfirm(null)}>
          <p>
            Mijenjaš rezultat za <strong>{prettyDay(day)}</strong>
            {dayNote(day)}. Danas je {prettyDay(today())}.
          </p>
          <p>Da li sigurno želiš da mijenjaš rezultat za dan koji nije današnji?</p>
          <div className="row">
            <button onClick={() => setConfirm(null)}>Odustani</button>
            <button
              className="primary"
              onClick={() => {
                const { run } = confirm
                setConfirm(null)
                run()
              }}
            >
              Da, izmijeni
            </button>
          </div>
        </Modal>
      )}

      {session ? (
        <EntryForm
          games={games}
          day={day}
          draft={draft}
          defaultGame={activeView === 'all' ? '' : activeView}
          callRpc={callRpc}
          guard={guard}
          onUndo={canUndo ? undo : null}
          onSaved={() => {
            setDraft(null)
            loadScores()
            loadAllScores()
          }}
          onGameAdded={loadGames}
        />
      ) : (
        <Login players={players} onLogin={saveSession} onRegistered={loadPlayers} />
      )}

      <details className="help">
        <summary>Kako se računa ukupni poredak?</summary>
        <p>
          Svaki rezultat se pretvara u procenat, pa se unutar igrice mjeri prema najboljem
          rezultatu tog dana (najbolji dobija 100). Kod igrica na vrijeme (Sumplete) najbrži
          dobija 100, a ostali najbrže vrijeme podijeljeno svojim, pa duplo sporiji dobija 50;
          ako je takvu igricu taj dan igrao samo jedan igrač, ona ne ulazi u ocjenu.
          Propuštene igrice se ne računaju. Ocjena dana
          je prosjek tih rezultata, blago povučen ka prosjeku grupe, tako da neko sa jednom
          odigranom igricom ne pretekne nekoga ko je bio odličan u više njih.
        </p>
        <p>
          Pločica rezultata je popunjena onoliko koliki je rezultat dio maksimuma, pa je 5/10
          popunjeno do pola (kod igrica na vrijeme pun je najbrži tog dana). Plava pločica je
          najbolji rezultat tog dana u svojoj igrici, a zlatna sa zvjezdicom najbolji ikada
          zabilježen u toj igrici. Ističe se samo kad igrica ima bar dva rezultata za poređenje.
        </p>
      </details>
        </>
      )}
    </main>
    </TimedCtx.Provider>
    </PlayersCtx.Provider>
  )
}

// Popup preko stranice. Zatvara se na Esc, klikom van njega ili na "zatvori".
function Modal({ title, onClose, children }) {
  const ref = useRef(null)
  useEffect(() => {
    if (!ref.current.open) ref.current.showModal()
  }, [])
  return (
    <dialog
      ref={ref}
      className="modal"
      onClose={onClose}
      onClick={(e) => e.target === ref.current && onClose()}
    >
      <div className="modal-in">
        <div className="row between modal-head">
          <h2>{title}</h2>
          <button type="button" className="link" onClick={onClose}>
            zatvori
          </button>
        </div>
        {children}
      </div>
    </dialog>
  )
}

// Razlika dva rezultata: ▲ je bolje, ▼ lošije (kod vremena je manje bolje).
function Delta({ diff, timed, unit = '' }) {
  if (Math.abs(diff) < 1e-9) return <span className="muted">isto</span>
  const better = timed ? diff < 0 : diff > 0
  const text = timed
    ? `${fmtTime(Math.abs(diff))} ${better ? 'brže' : 'sporije'}`
    : `${diff > 0 ? '+' : '−'}${fmt(Math.abs(diff))}${unit}`
  return (
    <span className={better ? 'up' : 'down'}>
      <span aria-hidden="true">{better ? '▲' : '▼'}</span> {text}
      <span className="sr"> ({better ? 'bolje' : 'lošije'})</span>
    </span>
  )
}

const avg = (list) => (list.length ? list.reduce((t, v) => t + v, 0) / list.length : null)

// Popup: današnji rezultati igrača u odnosu na jučerašnje.
function DayCompare({ player, games, allScores, onClose }) {
  const timed = useContext(TimedCtx)
  const t = today()
  const y = shiftDay(t, -1)
  const mine = allScores.filter((s) => s.player_id === player.id && (s.day === t || s.day === y))
  const at = (d, gameId) => mine.find((s) => s.day === d && s.game_id === gameId)
  const rows = games
    .map((g) => ({ g, was: at(y, g.id), now: at(t, g.id) }))
    .filter((r) => r.was || r.now)
  const show = (s) => (s ? showScore(s.score, s.max_score, timed.has(s.game_id)) : '–')
  const dayPct = (d) => avg(mine.filter((s) => s.day === d && !timed.has(s.game_id)).map(pct))
  const wasPct = dayPct(y)
  const nowPct = dayPct(t)

  return (
    <Modal title={`${player.name}: danas i juče`} onClose={onClose}>
      {!rows.length ? (
        <p className="muted">Nema rezultata ni za danas ni za juče.</p>
      ) : (
        <div className="scroll">
          <table className="cmp">
            <thead>
              <tr>
                <th>Igrica</th>
                <th className="num">Juče ({shortDay(y)})</th>
                <th className="num">Danas ({shortDay(t)})</th>
                <th className="num">Razlika</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ g, was, now }) => {
                const isTime = timed.has(g.id)
                // Isti maksimum: razlika u poenima; različit: u procentnim poenima.
                const sameMax = was && now && Number(was.max_score) === Number(now.max_score)
                return (
                  <tr key={g.id}>
                    <td>
                      <GameLabel name={g.name} />
                    </td>
                    <td className="num">{show(was)}</td>
                    <td className="num">{show(now)}</td>
                    <td className="num">
                      {!was || !now ? (
                        <span className="muted">–</span>
                      ) : isTime || sameMax ? (
                        <Delta diff={Number(now.score) - Number(was.score)} timed={isTime} />
                      ) : (
                        <Delta diff={pct(now) - pct(was)} unit="%" />
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
            {(wasPct !== null || nowPct !== null) && (
              <tfoot>
                <tr>
                  <td>Prosjek</td>
                  <td className="num">{wasPct === null ? '–' : `${fmt(wasPct)}%`}</td>
                  <td className="num">{nowPct === null ? '–' : `${fmt(nowPct)}%`}</td>
                  <td className="num">
                    {wasPct === null || nowPct === null ? (
                      <span className="muted">–</span>
                    ) : (
                      <Delta diff={nowPct - wasPct} unit="%" />
                    )}
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
      <p className="muted note">
        Prosjek je prosječan procenat odigranih igrica tog dana, bez igrica na vrijeme.
      </p>
    </Modal>
  )
}

// Popup: prosjek igrača po igricama u zadnjih 7 dana (računajući današnji).
function WeekAverage({ player, games, allScores, onClose }) {
  const timed = useContext(TimedCtx)
  const t = today()
  const from = shiftDay(t, -6)
  const own = allScores.filter((s) => s.player_id === player.id)
  const mine = own.filter((s) => s.day >= from && s.day <= t)
  // Prosjek igrača u igrici kroz sve dane, za poređenje sa zadnjih 7.
  const ever = (gameId) =>
    avg(own.filter((s) => s.game_id === gameId).map((s) => Number(s.score)))
  const rows = games
    .map((g) => {
      const list = mine.filter((s) => s.game_id === g.id)
      return {
        g,
        n: list.length,
        score: avg(list.map((s) => Number(s.score))),
        max: avg(list.map((s) => Number(s.max_score))),
      }
    })
    .filter((r) => r.n)
  const weekPct = avg(mine.filter((s) => !timed.has(s.game_id)).map(pct))

  return (
    <Modal title={`${player.name}: zadnjih 7 dana`} onClose={onClose}>
      <p className="muted note">
        Od {shortDay(from)} do {shortDay(t)}
        {weekPct !== null && (
          <>
            {' '}
            · prosječan procenat <strong>{fmt(weekPct)}%</strong>
          </>
        )}
      </p>
      {!rows.length ? (
        <p className="muted">Nema rezultata u zadnjih 7 dana.</p>
      ) : (
        <div className="scroll">
          <table className="cmp">
            <thead>
              <tr>
                <th>Igrica</th>
                <th className="num">Prosjek 7 dana</th>
                <th className="num">Odigrano</th>
                <th className="num">Prosjek ikada</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ g, n, score, max }) => {
                const isTime = timed.has(g.id)
                const unit = (v) => (isTime ? fmtTime(v) : fmt(v))
                const all = ever(g.id)
                return (
                  <tr key={g.id}>
                    <td>
                      <GameLabel name={g.name} />
                    </td>
                    <td className="num">
                      <strong>{unit(score)}</strong>
                      {!isTime && <span className="muted">/{fmt(max)}</span>}
                    </td>
                    <td className="num">{n}/7</td>
                    <td className="num">{all === null ? '–' : unit(all)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  )
}

function Avatar({ id, name }) {
  const player = useContext(PlayersCtx).get(id)
  const label = player?.name ?? name
  if (player?.avatar) {
    return (
      <span className="avatar" aria-hidden="true">
        {player.avatar}
      </span>
    )
  }
  return (
    <span className="avatar letter" aria-hidden="true">
      {(String(label).trim()[0] || '?').toUpperCase()}
    </span>
  )
}

function GameIcon({ name }) {
  const icon = gameIcon(name)
  if (icon.url) return <img className="gicon" src={icon.url} alt="" />
  return (
    <span className={`gicon ${icon.letter ? 'letter' : ''}`} aria-hidden="true">
      {icon.emoji || icon.letter}
    </span>
  )
}

// Ikonica i ime igrice u istom redu, poravnati po sredini.
function GameLabel({ name, className = '' }) {
  return (
    <span className={`glabel ${className}`}>
      <GameIcon name={name} />
      <span>{name}</span>
    </span>
  )
}

// Boja trake: iznad prosjeka grupe, ispod njega, ili na prosjeku (razlika manja od 1).
const level = (strength, groupAvg) =>
  Math.abs(strength - groupAvg) < 1 ? 'even' : strength > groupAvg ? 'above' : 'below'

function Profiles({ players, games, allScores, me, focus, callRpc, onChanged }) {
  const timed = useContext(TimedCtx)
  const stats = useMemo(() => strengths(allScores || [], timed), [allScores, timed])
  const [avatarError, setAvatarError] = useState('')
  const [picking, setPicking] = useState(false) // otvoren izbor avatara na svom profilu

  const pickAvatar = async (avatar) => {
    setAvatarError('')
    const err = await callRpc('set_avatar', { p_avatar: avatar })
    if (err) {
      return setAvatarError(
        /set_avatar|schema cache/i.test(err)
          ? 'Avatari još nisu uključeni u bazi: pokreni supabase/avatars.sql u Supabase SQL Editoru.'
          : err,
      )
    }
    onChanged()
    setPicking(false)
  }
  if (!allScores) return <p className="muted empty">Učitavanje…</p>

  const order = (p) => (p.id === focus ? 0 : p.id === me ? 1 : 2)
  const sorted = [...players].sort(
    (a, b) =>
      order(a) - order(b) ||
      (stats.byPlayer.get(b.id)?.overall ?? -1) - (stats.byPlayer.get(a.id)?.overall ?? -1),
  )

  return (
    <>
      <div className="cards">
        {sorted.map((p, i) => {
          const profile = stats.byPlayer.get(p.id)
          const played = games.filter((g) => profile?.games[g.id])
          return (
            <article key={p.id} className={`card ${p.id === focus ? 'focus' : ''}`} style={{ '--i': i }}>
              <header>
                {p.id === me ? (
                  <button
                    type="button"
                    className="avatar-btn"
                    aria-label="Promijeni avatar"
                    aria-expanded={picking}
                    title="Promijeni avatar"
                    onClick={() => setPicking(!picking)}
                  >
                    <Avatar id={p.id} name={p.name} />
                    <span className="edit" aria-hidden="true">✎</span>
                  </button>
                ) : (
                  <Avatar id={p.id} name={p.name} />
                )}
                <h2>{p.name}</h2>
                {profile && (
                  <div className="overall">
                    <strong>{fmt(profile.overall, 0)}</strong>
                    <span>ukupna jačina</span>
                  </div>
                )}
              </header>
              {p.id === me && picking && (
                <div className="picker">
                  <div className="row between">
                    <strong>Izaberi avatar</strong>
                    <button type="button" className="link" onClick={() => setPicking(false)}>
                      zatvori
                    </button>
                  </div>
                  <div className="avatars">
                    {AVATARS.map((a) => (
                      <button
                        key={a}
                        type="button"
                        className={a === p.avatar ? 'on' : ''}
                        aria-label={`Avatar ${a}`}
                        aria-pressed={a === p.avatar}
                        onClick={() => pickAvatar(a)}
                      >
                        {a}
                      </button>
                    ))}
                  </div>
                  {avatarError && <p className="error">{avatarError}</p>}
                </div>
              )}
              {!profile && <p className="muted">Još nema rezultata.</p>}
              {played.map((g) => {
                const s = profile.games[g.id]
                const group = stats.byGame.get(g.id)
                const isTime = timed.has(g.id)
                const unit = (v) => (isTime ? fmtTime(v) : fmt(v))
                // Traka: prosjek kao dio maksimuma igrice (227 od 450 je pola trake).
                // Vremenske igrice nemaju maksimum, pa se mjere prema najbržem igraču.
                const share = (v) => Math.max(0, Math.min(100, (v / s.avgMax) * 100))
                const fill = isTime || !(s.avgMax > 0) ? s.strength : share(s.avgScore)
                const mark = isTime || !(s.avgMax > 0) ? group.groupAvg : share(group.groupAvgScore)
                return (
                  <div key={g.id} className="metric">
                    <GameLabel name={g.name} className="mname" />
                    <span
                      className="bar"
                      role="img"
                      aria-label={`Prosjek ${unit(s.avgScore)}, prosjek grupe ${unit(group.groupAvgScore)}`}
                    >
                      <span className={`fill ${level(fill, mark)}`} style={{ width: `${fill}%` }} />
                      <span className="mark" style={{ left: `${mark}%` }} />
                    </span>
                    <strong className="mval" title="Prosječan rezultat">
                      {unit(s.avgScore)}
                      {!isTime && <span className="of">/{fmt(s.avgMax)}</span>}
                    </strong>
                    <small>
                      {s.isBest ? '★ najbolji na sajtu · ' : ''}odigrano {s.n}× · prosjek grupe{' '}
                      {unit(group.groupAvgScore)}
                    </small>
                  </div>
                )
              })}
            </article>
          )
        })}
      </div>
      <details className="help">
        <summary>Kako se računa jačina?</summary>
        <p>
          Uz svaku igricu piše tvoj prosječan rezultat u jedinicama te igrice: poeni, tačni
          odgovori ili vrijeme. Traka pokazuje koliki je to dio maksimuma igrice, pa je prosjek
          5 od 10 tačno pola trake, a crtica na njoj je prosjek grupe. Igrice na vrijeme nemaju
          maksimum, pa je kod njih puna traka najbrži igrač na sajtu.
        </p>
        <p>
          Ukupna jačina (0 do 100) se računa drugačije: u svakoj igrici tvoj prosjek se poredi sa
          prosjekom najboljeg igrača na sajtu, koji dobija 100, bez obzira na mogući maksimum.
          Ukupna jačina je prosjek tih ocjena po igricama.
        </p>
      </details>
    </>
  )
}

const MARKS = { record: '★ Najbolji rezultat ikada', best: 'Najbolji rezultat dana' }

function ScoreCell({ entry, mark, fill, isSelected, onSelect }) {
  const timed = useContext(TimedCtx)
  if (!entry) return <td className="muted">–</td>
  const note = entry.raw_text || 'Ručni unos'
  return (
    <td>
      <button
        className={`cell ${mark} ${isSelected ? 'on' : ''} ${entry.raw_text ? 'has-raw' : ''}`}
        title={mark ? `${MARKS[mark]}\n${note}` : note}
        style={{ '--p': `${Math.max(0, Math.min(100, fill))}%` }}
        onClick={() => onSelect({ playerId: entry.player_id, gameId: entry.game_id })}
      >
        {mark === 'record' && <span aria-hidden="true">★ </span>}
        {showScore(entry.score, entry.max_score, timed.has(entry.game_id))}
        {mark && <span className="sr"> ({MARKS[mark].replace('★ ', '')})</span>}
      </button>
    </td>
  )
}

const isSel = (selected, entry) =>
  !!selected && selected.playerId === entry.player_id && selected.gameId === entry.game_id

function TotalTable({ rows, games, playerName, me, selected, onSelect, onPlayer, markOf, fillOf }) {
  if (!rows.length) return <p className="muted empty">Nema rezultata za ovaj dan.</p>
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Igrač</th>
            {games.map((g) => (
              <th key={g.id}>
                <GameLabel name={g.name} />
              </th>
            ))}
            <th>Igrica</th>
            <th>Prosjek</th>
            <th>Ocjena</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={r.playerId} className={`r${Math.min(r.rank, 4)} ${r.playerId === me ? 'me' : ''}`} style={{ '--i': i }}>
              <td className="rank">
                <span>{r.rank}</span>
              </td>
              <td>
                <button className="player" onClick={() => onPlayer(r.playerId)}>
                  <Avatar id={r.playerId} name={playerName(r.playerId)} />
                  {playerName(r.playerId)}
                </button>
              </td>
              {games.map((g) => (
                <ScoreCell
                  key={g.id}
                  entry={r.entries[g.id]}
                  mark={r.entries[g.id] ? markOf(r.entries[g.id]) : ''}
                  fill={r.entries[g.id] ? fillOf(r.entries[g.id]) : 0}
                  isSelected={!!r.entries[g.id] && isSel(selected, r.entries[g.id])}
                  onSelect={onSelect}
                />
              ))}
              <td>{r.games}</td>
              <td>{r.avgPct === null ? '–' : `${fmt(r.avgPct)}%`}</td>
              <td className="rating">{fmt(r.rating)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function GameTable({ rows, playerName, me, selected, onSelect, onPlayer, markOf, fillOf }) {
  if (!rows.length) return <p className="muted empty">Niko još nije unio ovu igricu za ovaj dan.</p>
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Igrač</th>
            <th>Rezultat</th>
            <th>Procenat</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={r.playerId} className={`r${Math.min(r.rank, 4)} ${r.playerId === me ? 'me' : ''}`} style={{ '--i': i }}>
              <td className="rank">
                <span>{r.rank}</span>
              </td>
              <td>
                <button className="player" onClick={() => onPlayer(r.playerId)}>
                  <Avatar id={r.playerId} name={playerName(r.playerId)} />
                  {playerName(r.playerId)}
                </button>
              </td>
              <ScoreCell entry={r.entry} mark={markOf(r.entry)} fill={fillOf(r.entry)} isSelected={isSel(selected, r.entry)} onSelect={onSelect} />
              <td>{fmt(r.pct)}%</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Login({ players, onLogin, onRegistered }) {
  const [playerId, setPlayerId] = useState('')
  const [name, setName] = useState('')
  const [pin, setPin] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const isNew = playerId === 'new'

  const submit = async (e) => {
    e.preventDefault()
    setError('')
    if (!/^\d{4,8}$/.test(pin)) return setError('PIN mora imati 4 do 8 cifara.')
    setBusy(true)
    try {
      if (isNew) {
        const trimmed = name.trim()
        if (!trimmed) return setError('Upiši ime.')
        const { data, error: err } = await supabase.rpc('register_player', {
          p_name: trimmed,
          p_pin: pin,
        })
        if (err) {
          return setError(err.code === '23505' ? 'To ime je već zauzeto.' : err.message)
        }
        await onRegistered()
        onLogin({ id: data, name: trimmed, pin })
      } else {
        const { data, error: err } = await supabase.rpc('check_pin', {
          p_player: playerId,
          p_pin: pin,
        })
        if (err) return setError(err.message)
        if (data !== 'ok') return setError(ERRORS[data] || 'Greška.')
        onLogin({ id: playerId, name: players.find((p) => p.id === playerId)?.name, pin })
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="panel" onSubmit={submit}>
      <h2>Prijava za unos rezultata</h2>
      <div className="row">
        <select value={playerId} onChange={(e) => setPlayerId(e.target.value)} required>
          <option value="">Izaberi igrača…</option>
          {players.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
          <option value="new">+ Novi igrač</option>
        </select>
        {isNew && (
          <input
            placeholder="Ime"
            value={name}
            maxLength={30}
            onChange={(e) => setName(e.target.value)}
          />
        )}
        <input
          type="password"
          inputMode="numeric"
          autoComplete="off"
          placeholder={isNew ? 'Novi PIN (4-8 cifara)' : 'PIN'}
          value={pin}
          maxLength={8}
          onChange={(e) => setPin(e.target.value)}
        />
        <button className="primary" disabled={busy || !playerId}>
          {isNew ? 'Napravi igrača' : 'Prijavi se'}
        </button>
      </div>
      {error && <p className="error">{error}</p>}
    </form>
  )
}

function EntryForm({ games, day, draft, defaultGame, callRpc, guard, onUndo, onSaved, onGameAdded }) {
  const [gameId, setGameId] = useState(defaultGame)
  const [scoreText, setScoreText] = useState('')
  const [raw, setRaw] = useState('')
  const [message, setMessage] = useState(null) // { ok, text }
  const [busy, setBusy] = useState(false)
  const [newGame, setNewGame] = useState('')
  const [newMax, setNewMax] = useState('')
  const [skipped, setSkipped] = useState([]) // indeksi blokova izbačenih iz grupnog unosa

  useEffect(() => {
    if (defaultGame) setGameId(defaultGame)
  }, [defaultGame])

  // "Izmijeni" na postojećem rezultatu puni formu.
  useEffect(() => {
    if (!draft) return
    setGameId(draft.game_id)
    setScoreText(
      showScore(draft.score, draft.max_score, isTimed(games.find((g) => g.id === draft.game_id))),
    )
    setRaw(draft.raw_text || '')
    setMessage(null)
  }, [draft])

  const game = games.find((g) => g.id === gameId)
  const timedGame = isTimed(game)
  const parsed = parseScore(scoreText, maxOf(game), timedGame)

  // Zalijepljen tekst sa više igrica odjednom: pregled svih blokova umjesto jednog unosa.
  const items = useMemo(() => splitShare(raw, games), [raw, games])
  const batch = items.length >= 2 ? items.filter((_, i) => !skipped.includes(i)) : null
  const batchReady = batch ? batch.filter((it) => it.score !== null) : []

  const onRawChange = (text) => {
    setRaw(text)
    setSkipped([])
    setMessage(null)
    const parts = splitShare(text, games)
    if (parts.length !== 1) return
    const [only] = parts
    if (only.score !== null) setScoreText(showScore(only.score, only.max, only.timed))
    if (only.game) setGameId(only.game.id)
  }

  const saveBatch = async () => {
    setBusy(true)
    setMessage(null)
    const errors = []
    let known = games
    const done = [] // sačuvani rezultati, za "Poništi"
    try {
      // Prvo se prave igrice koje još ne postoje, pa se lista učita ponovo.
      const missing = batchReady.filter((it) => !it.game)
      for (const it of missing) {
        const err = await callRpc('add_game', { p_name: it.title, p_default_max: it.max })
        if (err && !err.includes('games_name_key')) errors.push(`${it.title}: ${err}`)
      }
      if (missing.length) {
        const { data } = await supabase.from('games').select('id,name,default_max')
        if (data) known = data
        onGameAdded()
      }
      for (const it of batchReady) {
        const target = it.game || known.find((g) => norm(g.name) === norm(it.title))
        if (!target) continue
        const err = await callRpc('save_score', {
          p_game: target.id,
          p_day: day,
          p_score: it.score,
          p_max: it.max,
          p_raw: it.raw,
        })
        if (err) errors.push(`${it.title}: ${err}`)
        else done.push({ game_id: target.id, day })
      }
    } finally {
      setBusy(false)
    }
    const saved = done.length
    if (saved) onSaved()
    if (errors.length) {
      return setMessage({
        ok: false,
        text: `Sačuvano ${saved}. Greške: ${errors.join('; ')}`,
        undo: saved ? done : null,
      })
    }
    setMessage({ ok: true, text: `Sačuvano rezultata: ${saved} (${prettyDay(day)})`, undo: done })
    setRaw('')
    setSkipped([])
    setScoreText('')
  }

  const submit = (e) => {
    e.preventDefault()
    if (batch) return guard(saveBatch)
    if (!game) return setMessage({ ok: false, text: 'Izaberi igricu.' })
    if (!parsed) {
      return setMessage({
        ok: false,
        text: timedGame
          ? 'Upiši vrijeme, npr. 1:06.34.'
          : 'Upiši rezultat u formatu ostvareno/maksimum, npr. 300/500.',
      })
    }
    guard(saveOne)
  }

  const saveOne = async () => {
    setBusy(true)
    const err = await callRpc('save_score', {
      p_game: game.id,
      p_day: day,
      p_score: parsed.score,
      p_max: parsed.max,
      p_raw: raw,
    })
    setBusy(false)
    if (err) return setMessage({ ok: false, text: err })
    setMessage({
      ok: true,
      text: `Sačuvano: ${game.name} ${showScore(parsed.score, parsed.max, timedGame)} (${prettyDay(day)})`,
      undo: [{ game_id: game.id, day }],
    })
    setScoreText('')
    setRaw('')
    onSaved()
  }

  const undoSaved = async () => {
    setBusy(true)
    const err = await onUndo(message.undo)
    setBusy(false)
    setMessage(err ? { ok: false, text: err } : { ok: true, text: 'Poništeno.' })
  }

  const addGame = async (e) => {
    e.preventDefault()
    const name = newGame.trim()
    if (!name) return
    const max = newMax.trim() ? Number(newMax.replace(',', '.')) : null
    if (max !== null && !(max > 0)) {
      return setMessage({ ok: false, text: 'Maksimum mora biti pozitivan broj.' })
    }
    const err = await callRpc('add_game', { p_name: name, p_default_max: max })
    if (err) {
      return setMessage({
        ok: false,
        text: err.includes('games_name_key') ? 'Igrica sa tim imenom već postoji.' : err,
      })
    }
    setNewGame('')
    setNewMax('')
    setMessage({ ok: true, text: `Dodata igrica: ${name}` })
    onGameAdded()
  }

  return (
    <section className="panel">
      <h2>
        Unos rezultata za {prettyDay(day)}
        {day !== today() && <em className="tag">nije danas</em>}
      </h2>
      <form onSubmit={submit}>
        <textarea
          rows={4}
          placeholder="Zalijepi share tekst iz igrice (igrica i rezultat se prepoznaju automatski)…"
          value={raw}
          onChange={(e) => onRawChange(e.target.value)}
        />
        {batch ? (
          <>
            <ul className="batch">
              {items.map((it, i) =>
                skipped.includes(i) ? null : (
                  <li key={i}>
                    <span className="glabel">
                      <GameIcon name={it.game ? it.game.name : it.title} />
                      <strong>{it.game ? it.game.name : it.title}</strong>
                      {!it.game && it.score !== null && <em className="tag">nova igrica</em>}
                    </span>
                    <span>
                      {it.score !== null ? (
                        showScore(it.score, it.max, it.timed)
                      ) : (
                        <span className="muted">rezultat nije prepoznat, preskače se</span>
                      )}
                    </span>
                    <button
                      type="button"
                      className="link"
                      onClick={() => setSkipped([...skipped, i])}
                    >
                      izbaci
                    </button>
                  </li>
                ),
              )}
            </ul>
            <button className="primary" disabled={busy || !batchReady.length}>
              Sačuvaj sve ({batchReady.length})
            </button>
          </>
        ) : (
          <div className="row">
            <select value={gameId} onChange={(e) => setGameId(e.target.value)}>
              <option value="">Igrica…</option>
              {games.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
            <input
              placeholder={
                timedGame
                  ? 'npr. 1:06.34'
                  : game?.default_max
                    ? `npr. 8/${fmt(game.default_max)}`
                    : 'npr. 300/500'
              }
              value={scoreText}
              onChange={(e) => {
                setScoreText(e.target.value)
                setMessage(null)
              }}
            />
            <button className="primary" disabled={busy}>
              Sačuvaj
            </button>
          </div>
        )}
      </form>
      {message && (
        <p className={message.ok ? 'ok' : 'error'}>
          {message.text}{' '}
          {message.undo && onUndo && (
            <button type="button" className="link" disabled={busy} onClick={undoSaved}>
              Poništi
            </button>
          )}
        </p>
      )}

      <details>
        <summary>Dodaj novu igricu</summary>
        <form className="row" onSubmit={addGame}>
          <input
            placeholder="Naziv igrice"
            value={newGame}
            maxLength={40}
            onChange={(e) => setNewGame(e.target.value)}
          />
          <input
            placeholder="Maksimum (opciono)"
            inputMode="decimal"
            value={newMax}
            onChange={(e) => setNewMax(e.target.value)}
          />
          <button>Dodaj</button>
        </form>
      </details>
    </section>
  )
}
