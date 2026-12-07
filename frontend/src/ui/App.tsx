import { ChangeEvent, FormEvent, useCallback, useEffect, useRef, useState } from 'react'

const API = import.meta.env.VITE_API_URL?.replace(/\/$/, '') || (import.meta.env.DEV ? 'http://127.0.0.1:18000' : '')
let currentAccessCode = sessionStorage.getItem('poolwatch-access-code') || ''
function apiUrl(path: string) {
  if (!API) throw new Error('The monitoring backend is not configured. Set VITE_API_URL in the Vercel project settings.')
  return `${API}${path}`
}
async function authorizedFetch(path: string, init?: RequestInit) {
  const headers = new Headers(init?.headers)
  if (currentAccessCode) headers.set('Authorization', `Bearer ${currentAccessCode}`)
  const response = await fetch(apiUrl(path), {...init, headers})
  if (response.status === 401 && currentAccessCode) {
    const detail = (await response.clone().json().catch(() => ({}))).detail
    if (detail === 'Enter the monitoring access code.') {
      currentAccessCode = ''
      sessionStorage.removeItem('poolwatch-access-code')
      window.dispatchEvent(new Event('poolwatch-auth-expired'))
    }
  }
  return response
}
type Job = { id: string; filename: string; status: string; progress: number; created_at: string; error?: string; summary?: { frames_processed: number; tracks_seen: number; risk_assessed: boolean; risk_reason?: string; pose_available?: boolean; pose_detections?: number }; video_url?: string | null }
type Incident = { id: number; job_id: string; track_id: number; state: string; score: number | null; timestamp_seconds: number; created_at: string; class_name?: string | null }

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await authorizedFetch(path, init)
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).detail || `Request failed (${response.status})`)
  return response.json()
}

function uploadVideo(form: FormData, onProgress: (loaded: number, total: number) => void): Promise<Job> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest()
    request.open('POST', apiUrl('/api/jobs'))
    request.timeout = 30 * 60 * 1000
    if (currentAccessCode) request.setRequestHeader('Authorization', `Bearer ${currentAccessCode}`)
    request.upload.onprogress = event => { if (event.lengthComputable) onProgress(event.loaded, event.total) }
    request.onerror = () => reject(new Error('Upload connection failed. Check that the backend PC is online and try again.'))
    request.ontimeout = () => reject(new Error('Upload timed out. Keep the backend PC online and retry with a smaller video.'))
    request.onload = () => {
      if (request.status === 401 && currentAccessCode) {
        currentAccessCode = ''
        sessionStorage.removeItem('poolwatch-access-code')
        window.dispatchEvent(new Event('poolwatch-auth-expired'))
        reject(new Error('Your access code was rejected. Enter it again.'))
        return
      }
      let body: any = {}
      try { body = JSON.parse(request.responseText) } catch { /* keep fallback message */ }
      if (request.status < 200 || request.status >= 300) {
        reject(new Error(body.detail || `Upload failed (${request.status}).`)); return
      }
      resolve(body as Job)
    }
    request.send(form)
  })
}

export default function App() {
  const [accessCode, setAccessCode] = useState(currentAccessCode)
  useEffect(() => {
    const clear = () => setAccessCode('')
    window.addEventListener('poolwatch-auth-expired', clear)
    return () => window.removeEventListener('poolwatch-auth-expired', clear)
  }, [])
  const login = (code: string) => {
    currentAccessCode = code
    sessionStorage.setItem('poolwatch-access-code', code)
    setAccessCode(code)
  }
  const logout = () => {
    currentAccessCode = ''
    sessionStorage.removeItem('poolwatch-access-code')
    setAccessCode('')
  }
  return accessCode ? <MonitoringApp onLogout={logout} /> : <AccessGate onAuthenticated={login} />
}

function AccessGate({onAuthenticated}: {onAuthenticated: (code: string) => void}) {
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError('')
    try {
      const response = await fetch(apiUrl('/api/auth/verify'), {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({access_code: code})})
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).detail || 'Could not verify the access code.')
      onAuthenticated(code)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not connect to the monitoring service.')
    } finally { setBusy(false) }
  }
  return <main className="shell" style={{minHeight: '100vh', display: 'grid', placeItems: 'center'}}>
    <section className="panel" style={{width: 'min(100%, 460px)', padding: '2rem'}}>
      <p className="eyebrow">POOLWATCH · PRIVATE MONITORING</p><h1 style={{fontSize: '2rem', margin: '0 0 .5rem'}}>Enter access code</h1>
      <p className="subtle">Use the private monitoring code provided by the system owner.</p>
      <form onSubmit={unlock} style={{display: 'grid', gap: '1rem', marginTop: '1.5rem'}}>
        <label>ACCESS CODE<input autoComplete="current-password" type="password" required value={code} onChange={event => setCode(event.target.value)} aria-label="Monitoring access code" style={{display: 'block', width: '100%', marginTop: '.5rem'}} /></label>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="camera-connect" disabled={busy || !code}>{busy ? 'CHECKING…' : 'UNLOCK MONITOR'}</button>
      </form>
    </section>
  </main>
}

function MonitoringApp({onLogout}: {onLogout: () => void}) {
  const [health, setHealth] = useState<any>(null)
  const [jobs, setJobs] = useState<Job[]>([])
  const [incidents, setIncidents] = useState<Incident[]>([])
  const [selected, setSelected] = useState<Job | null>(null)
  const [busy, setBusy] = useState(false)
  const [uploadProgress, setUploadProgress] = useState<{percent: number; mbps: number} | null>(null)
  const [error, setError] = useState('')
  const [incidentsLoaded, setIncidentsLoaded] = useState(false)
  const [soundEnabled, setSoundEnabled] = useState(true)
  const [screen, setScreen] = useState<'analysis' | 'cctv' | 'webcam' | 'phone'>('analysis')
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const knownIncidents = useRef<Set<number> | null>(null)
  const refreshPending = useRef(false)
  const incidentPollPending = useRef(false)
  const alertedIncidentIds = useRef<Set<number>>(new Set())
  const alertableJobs = useRef<Set<string>>(new Set())
  const buzzerPlaying = useRef(false)
  const audioContext = useRef<AudioContext | null>(null)

  const selectedId = selected?.id ?? null
  const refresh = useCallback(async () => {
    if (refreshPending.current) return
    refreshPending.current = true
    try {
      const [h, j, i] = await Promise.all([api<any>('/api/health'), api<Job[]>('/api/jobs'), api<Incident[]>('/api/incidents')])
      setHealth(h); setJobs(j); setIncidents(i)
      setIncidentsLoaded(true)
      if (selectedId) {
        const updated = await api<Job>(`/api/jobs/${selectedId}`)
        setSelected(current => current?.id === selectedId ? { ...current, ...updated } : current)
      }
      setError('')
    } catch (e) { setError(e instanceof Error ? e.message : 'Unable to connect to the monitoring service.') }
    finally { refreshPending.current = false }
  }, [selectedId])

  useEffect(() => {
    let active = true
    let timer = 0
    const poll = async () => {
      await refresh()
      if (active) timer = window.setTimeout(() => void poll(), 5000)
    }
    void poll()
    return () => { active = false; window.clearTimeout(timer) }
  }, [refresh])
  useEffect(() => {
    if (!soundEnabled) return
    let active = true
    let timer = 0
    const poll = async () => {
      if (!incidentPollPending.current) {
        incidentPollPending.current = true
        try { setIncidents(await api<Incident[]>('/api/incidents')) }
        catch { /* The connection banner reports backend availability. */ }
        finally { incidentPollPending.current = false }
      }
      if (active) timer = window.setTimeout(() => void poll(), 1000)
    }
    void poll()
    return () => { active = false; window.clearTimeout(timer) }
  }, [soundEnabled])
  useEffect(() => {
    if (!incidentsLoaded) return
    const next = new Set(incidents.map(item => item.id))
    const newDrowning = incidents.filter(item => item.class_name?.trim().toLowerCase() === 'drowning detector'
      && !alertedIncidentIds.current.has(item.id)
      && (knownIncidents.current === null ? alertableJobs.current.has(item.job_id) : !knownIncidents.current.has(item.id) || alertableJobs.current.has(item.job_id)))
    // Do not suppress or mark a new warning as handled just because the browser
    // suspended its AudioContext. playBuzzer() resumes the context before playing.
    if (soundEnabled && newDrowning.length) {
      newDrowning.forEach(item => alertedIncidentIds.current.add(item.id))
      playAlert()
    }
    knownIncidents.current = next
  }, [incidents, soundEnabled, incidentsLoaded])

  function getAudioContext() {
    if (typeof AudioContext === 'undefined') return null
    audioContext.current ??= new AudioContext()
    return audioContext.current
  }

  async function playBuzzer() {
    const context = getAudioContext()
    if (!context) return
    if (buzzerPlaying.current) return
    buzzerPlaying.current = true
    try { await context.resume() } catch { buzzerPlaying.current = false; return }
    window.setTimeout(() => { buzzerPlaying.current = false }, 2850)
    // A repeated, two-tone square-wave buzzer. The gain is close to full browser
    // output; the operating system and device still control the actual volume.
    const startAt = context.currentTime + 0.03
    for (let i = 0; i < 6; i++) {
      const start = startAt + i * 0.43
      const end = start + 0.31
      for (const frequency of [720 + (i % 2) * 110, 960 - (i % 2) * 110]) {
        const tone = context.createOscillator()
        const volume = context.createGain()
        tone.type = 'square'
        tone.frequency.setValueAtTime(frequency, start)
        volume.gain.setValueAtTime(0.0001, start)
        volume.gain.exponentialRampToValueAtTime(0.42, start + 0.015)
        volume.gain.setValueAtTime(0.42, end - 0.025)
        volume.gain.exponentialRampToValueAtTime(0.0001, end)
        tone.connect(volume)
        volume.connect(context.destination)
        tone.start(start)
        tone.stop(end + 0.01)
      }
    }
  }

  function toggleSound() {
    const next = !soundEnabled
    setSoundEnabled(next)
    if (next) {
      void getAudioContext()?.resume()
      const activeWarning = incidents.find(item => selected?.id === item.job_id && item.class_name?.trim().toLowerCase() === 'drowning detector' && !alertedIncidentIds.current.has(item.id))
      if (activeWarning && (selected?.status === 'processing' || selected?.status === 'queued')) {
        alertedIncidentIds.current.add(activeWarning.id)
        void playBuzzer()
      }
    }
  }

  function unlockSound() {
    if (!soundEnabled) return
    const context = getAudioContext()
    if (!context) return
    void context.resume().then(() => {
      if (context.state !== 'running') return
      const pending = incidents.find(item => item.class_name?.trim().toLowerCase() === 'drowning detector'
        && !alertedIncidentIds.current.has(item.id)
        && (alertableJobs.current.has(item.job_id) || knownIncidents.current?.has(item.id) === false))
      if (pending) {
        alertedIncidentIds.current.add(pending.id)
        void playBuzzer()
      }
    }).catch(() => undefined)
  }

  function playAlert() {
    if (soundEnabled) void playBuzzer()
  }

  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setBusy(true); setUploadProgress({percent: 0, mbps: 0}); setError('')
    const form = new FormData(); form.append('file', file)
    try {
      const startedAt = performance.now()
      const job = await uploadVideo(form, (loaded, total) => {
        const seconds = Math.max((performance.now() - startedAt) / 1000, 0.1)
        setUploadProgress({percent: Math.min(99, Math.round(loaded / total * 100)), mbps: loaded / seconds / 1024 / 1024})
      })
      setUploadProgress({percent: 100, mbps: 0})
      alertableJobs.current.add(job.id)
      setSelected(job); await refresh()
    } catch (e) { setError(e instanceof Error ? e.message : 'Upload failed.') }
    finally { setBusy(false); setUploadProgress(null) }
  }

  function changeScreen(next: typeof screen) {
    setScreen(next)
    setMobileMenuOpen(false)
    if (next === 'analysis') setSelected(null)
  }

  return <main className="shell" onPointerDownCapture={unlockSound} onKeyDownCapture={unlockSound}>
    <a className="skip-link" href="#main-content">Skip to content</a>
    <header className="top">
      <a className="brand" href="#home" onClick={event => { event.preventDefault(); changeScreen('analysis') }} aria-label="PoolWatch home">
        <span className="mark" aria-hidden="true">◉</span><span><strong>POOLWATCH</strong><small>POOL MONITORING PROTOTYPE</small></span>
      </a>
      <button className={`menu-toggle ${mobileMenuOpen ? 'open' : ''}`} aria-label={mobileMenuOpen ? 'Close navigation' : 'Open navigation'} aria-expanded={mobileMenuOpen} onClick={() => setMobileMenuOpen(value => !value)}><span/><span/><span/></button>
      <nav className={`screen-nav ${mobileMenuOpen ? 'open' : ''}`} aria-label="Application screens">
        <button className={screen === 'analysis' ? 'screen-tab active' : 'screen-tab'} aria-current={screen === 'analysis' ? 'page' : undefined} onClick={() => changeScreen('analysis')}>Video analysis</button>
        <button className={screen === 'cctv' ? 'screen-tab active' : 'screen-tab'} aria-current={screen === 'cctv' ? 'page' : undefined} onClick={() => changeScreen('cctv')}>CCTV live</button>
        <button className={screen === 'webcam' ? 'screen-tab active' : 'screen-tab'} aria-current={screen === 'webcam' ? 'page' : undefined} onClick={() => changeScreen('webcam')}>PC webcam</button>
        <button className={screen === 'phone' ? 'screen-tab active' : 'screen-tab'} aria-current={screen === 'phone' ? 'page' : undefined} onClick={() => changeScreen('phone')}>Phone alerts</button>
      </nav>
      <div className="header-tools">
        <div className="connection"><i className={health?.status === 'ok' ? 'dot online' : 'dot'} />{health?.status === 'ok' ? 'Service connected' : 'Service offline'}</div>
        <button className={`sound-toggle ${soundEnabled ? 'active' : 'sound-off'}`} aria-pressed={soundEnabled} onClick={toggleSound}>Alarm {soundEnabled ? 'on' : 'off'}</button>
        <button className="sound-test" onClick={() => void playBuzzer()}>Test sound</button>
        <button className="text-button" onClick={onLogout}>Lock</button>
      </div>
    </header>
    <div id="main-content">
    {screen === 'phone' ? <PhoneAlertsPanel /> : screen === 'cctv' ? <CctvPanel /> : screen === 'webcam' ? <WebcamPanel onAlert={() => { if (soundEnabled) playAlert() }} /> : <>
    {uploadProgress && <section className="upload-progress" role="status"><div className="progress-label"><span>Sending video to your computer</span><b>{uploadProgress.percent}%</b></div><div className="progress"><i style={{width: `${uploadProgress.percent}%`}}/></div><small>{uploadProgress.mbps.toFixed(2)} MB per second. Analysis begins after upload.</small></section>}
    {!selected && <section className="hero hero-3d" id="home"><div className="hero-copy"><p className="eyebrow hero-kicker"><span className="kicker-mark"/>POOL MONITORING / VIDEO REVIEW</p><h1>Watch the water.<br/><span>Hear the alert.</span></h1><p className="lead">Review pool footage frame by frame, follow tracked swimmers, and send sustained drowning detections to a paired Android phone.</p><label className={`upload ${busy ? 'disabled' : ''}`}><input type="file" accept="video/*,.mp4,.mov,.avi,.mkv,.webm" disabled={busy} onChange={upload}/><span>{busy ? `Uploading ${uploadProgress?.percent ?? 0}%` : 'Analyze a video'}</span><span className="button-arrow" aria-hidden="true">↗</span></label><span className="meta">MP4, MOV, AVI, MKV, WEBM · up to {health?.max_upload_mb ?? 500} MB</span><div className="hero-trust"><span className="trust-bead"/><span>Prototype for supervised pool review</span></div></div>
      <div className="hero-art-wrap"><div className="hero-art-top"><span className="art-title"><i className={`pulse ${health?.status === 'ok' ? 'connected' : ''}`}/>POOLWATCH <b>/</b> POOL SAFETY</span></div><figure className="pool-photo"><img src="https://images.pexels.com/photos/4785059/pexels-photo-4785059.jpeg?auto=compress&dpr=1&h=1200&w=1000" alt="Aerial photograph of swimmers and palm shade across a bright outdoor pool in Hawaii."/><figcaption className="photo-label"><b>REFERENCE SCENE</b><span>Stock image · not a live camera feed</span></figcaption></figure><a className="photo-credit" href="https://www.pexels.com/photo/aerial-photography-of-people-swimming-on-the-pool-4785059/" target="_blank" rel="noreferrer">Photo by Jess Loiterton on Pexels <span aria-hidden="true">↗</span></a></div>
      <div className="hero-status-strip"><div className="hero-status-item"><span className="status-index">01</span><div><b>Person tracking</b><small>DeepSORT identity tracking</small></div><span className="status-live">READY</span></div><div className="hero-status-item"><span className="status-index">02</span><div><b>Live camera</b><small>{health?.cctv_enabled ? 'Camera connected' : 'No camera connected'}</small></div><span className={health?.cctv_enabled ? 'status-live' : 'status-wait'}>{health?.cctv_enabled ? 'LIVE' : 'WAITING'}</span></div><div className="hero-status-item"><span className="status-index">03</span><div><b>Phone alarm</b><small>Pair an Android device</small></div><span className="status-live">PAIR</span></div></div>
    </section>}
    {!selected && <section className="proof-strip reveal"><div><span className="eyebrow">LATEST MODEL RUN</span><b>50 epochs</b><small>YOLOv8n on a Tesla T4</small></div><div><span className="eyebrow">HELD OUT SET</span><b>984 images</b><small>Separate image detection evaluation</small></div><div><span className="eyebrow">MAP50</span><b>0.873</b><small>Image boxes, not video rescue accuracy</small></div></section>}
    {error && <div className="error" role="alert">{error}<button onClick={() => void refresh()}>Retry</button></div>}
    {selected ? <Monitor job={selected} incidents={incidents.filter(i => i.job_id === selected.id)} health={health} busy={busy} onUpload={upload} onViewAll={() => setSelected(null)} soundEnabled={soundEnabled} onToggleSound={toggleSound} onTestBuzzer={() => void playBuzzer()}/> : <>
      <section className="grid"><div className="panel"><div className="panel-title"><div><p className="eyebrow">VIDEO ANALYSIS</p><h2>Videos and results</h2></div><span className="count">{jobs.length} clips</span></div>
        {jobs.length === 0 ? <div className="empty"><span aria-hidden="true">▧</span><strong>No videos analyzed</strong><p>Choose a pool clip to create the first analysis.</p><label className="text-upload"><input type="file" accept="video/*,.mp4,.mov,.avi,.mkv,.webm" disabled={busy} onChange={upload}/><span>Choose a video</span></label></div> : <div className="job-list">{jobs.map(job => <button className="job" key={job.id} aria-label={`${job.status === 'completed' ? 'View result for' : 'Open'} ${job.filename}`} onClick={() => void api<Job>(`/api/jobs/${job.id}`).then(opened => { if (opened.status === 'processing' || opened.status === 'queued') alertableJobs.current.add(opened.id); setSelected(opened) }).catch(e => setError(e.message))}><span className="file-icon" aria-hidden="true">▶</span><span className="job-name"><b>{job.filename}</b><small>{new Date(job.created_at).toLocaleString()}</small></span><span className={`badge ${job.status}`}>{job.status === 'completed' ? 'Ready to view' : job.status === 'failed' ? 'Needs attention' : job.status === 'queued' ? 'Queued' : 'Analyzing'}</span><span className="arrow" aria-hidden="true">›</span></button>)}</div>}
      </div><div className="panel incidents"><div className="panel-title"><div><p className="eyebrow">EVENT HISTORY</p><h2>Recent alerts</h2></div><div className="event-tools"><button className="sound-test" onClick={() => void playBuzzer()}>Test sound</button><span className="count">{incidents.length}</span></div></div>{incidents.length === 0 ? <div className="empty compact"><span aria-hidden="true">◷</span><strong>No detector alerts yet</strong><p>A sustained drowning detection appears here with its track and timestamp.</p></div> : <div className="incident-list">{incidents.slice(0, 8).map(i => <div className="incident" key={i.id}><span className={i.state === 'EMERGENCY' ? 'incident-icon emergency' : 'incident-icon'}>!</span><div><b>{i.class_name || i.state} · {i.state} · Track {i.track_id}</b><small>Job {i.job_id.slice(0, 8)} · {i.timestamp_seconds.toFixed(1)} sec</small></div><time>{new Date(i.created_at).toLocaleDateString()}</time></div>)}</div>}</div></section>
      <TaglineReveal />
      <section className="feature-section reveal"><div className="section-heading"><p className="eyebrow">WHAT YOU CAN REVIEW</p><h2 className="heading-3">A clearer view of each clip</h2><p className="body-6">The console brings the video, tracked identities, and alert history into one place.</p></div><div className="feature-grid"><article className="feature-card"><span className="feature-mark">01</span><h3>Follow tracked swimmers</h3><p>Person boxes and track IDs stay visible through the processed frames.</p></article><article className="feature-card"><span className="feature-mark">02</span><h3>Review the alert moment</h3><p>Open the annotated result and inspect the event timestamp beside the clip.</p></article><article className="feature-card"><span className="feature-mark">03</span><h3>Ring a paired phone</h3><p>Keep the Android monitor active to receive an audible alert from the backend.</p></article></div></section>
      <section className="steps-section reveal"><div className="section-heading"><p className="eyebrow">THREE STEPS</p><h2 className="heading-3">From clip to alert</h2></div><div className="steps-grid"><article><span>01</span><h3>Choose a pool video</h3><p>Upload a clip or open a live camera view.</p></article><article><span>02</span><h3>Watch tracked frames</h3><p>Review detected people, class labels, and progress.</p></article><article><span>03</span><h3>Connect the phone</h3><p>Pair Android with the backend to sound when a new drowning alert is recorded.</p></article></div></section>
      <section className="faq-section reveal"><div className="section-heading"><p className="eyebrow">BEFORE YOU START</p><h2 className="heading-3">Questions and limits</h2></div><div className="faq-list"><details><summary>What does PoolWatch detect?</summary><p>The trained detector labels visible people as swimming or drowning. The result is a research signal, not a diagnosis or a guarantee that every event will be found.</p></details><details><summary>How do I connect an Android phone?</summary><p>Download the Android app, enter the backend address and the same monitoring code, allow notifications, then start monitoring. A local demo needs both devices on the same Wi Fi network.</p></details><details><summary>Will the phone ring in the background?</summary><p>The Android foreground service checks for new alerts while it is active. Android can still interrupt service after force stop, power restrictions, loss of network, or denied notification permission.</p></details><details><summary>Does this work with every pool video?</summary><p>No model can be promised to detect every drowning event in every camera view. Test new camera angles and lighting with a trained lifeguard watching.</p></details><details><summary>Where does the uploaded video go?</summary><p>The browser sends it to the configured backend for analysis. Local development stores files on the project computer. A hosted backend uses its own configured storage.</p></details><details><summary>What does the model score mean?</summary><p>It is an object detection confidence value. It is not a calibrated probability of drowning or a measure of how severe an emergency is.</p></details></div></section>
      <section className="final-cta reveal"><div><p className="eyebrow">READY TO REVIEW A CLIP</p><h2 className="heading-3">Start with a video you can verify</h2><p className="body-6">Use a permitted sample and keep a trained person supervising.</p></div><label className={`upload ${busy ? 'disabled' : ''}`}><input type="file" accept="video/*,.mp4,.mov,.avi,.mkv,.webm" disabled={busy} onChange={upload}/><span>{busy ? 'Uploading video' : 'Analyze a video'}</span></label></section>
    </>}
    </>}
    </div>
    <footer><span>POOLWATCH <i/> RESEARCH BUILD 0.1</span><p>Prototype only. Keep lifeguards and emergency procedures in place.</p><nav aria-label="Legal information"><a href="/privacy.html">Privacy</a><a href="/terms.html">Terms</a></nav></footer>
  </main>
}

function TaglineReveal() {
  const ref = useRef<HTMLElement>(null)
  useEffect(() => {
    const target = ref.current
    if (!target) return
    const words = Array.from(target.querySelectorAll<HTMLElement>('.tagline-word'))
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      words.forEach(word => word.classList.add('is-visible'))
      return
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        words.forEach((word, index) => window.setTimeout(() => word.classList.add('is-visible'), index * 35))
        observer.disconnect()
      }
    }, {threshold: 0.25})
    observer.observe(target)
    return () => observer.disconnect()
  }, [])
  const words = 'A calm surface can hide a changing situation. Keep people in view, review every alert, and let trained staff make the decision.'.split(' ')
  return <section className="tagline-section reveal" ref={ref} aria-label="PoolWatch principle"><p className="eyebrow">A SECOND SET OF EYES</p><p className="tagline" aria-label={words.join(' ')}>{words.map((word, index) => <span className="tagline-word" aria-hidden="true" key={index}>{word}{index < words.length - 1 ? ' ' : ''}</span>)}</p></section>
}

function PhoneAlertsPanel() {
  const [devices, setDevices] = useState<Array<{device_name: string; last_seen: string}>>([])
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    let timer = 0
    const poll = async () => {
      try {
        const data = await api<{connected: number; devices: Array<{device_name: string; last_seen: string}>}>('/api/mobile/status')
        if (active) { setDevices(data.devices || []); setError('') }
      } catch (reason) {
        if (active) setError(reason instanceof Error ? reason.message : 'Could not check phone connection.')
      }
      if (active) timer = window.setTimeout(() => void poll(), 5000)
    }
    void poll()
    return () => { active = false; window.clearTimeout(timer) }
  }, [])
  const backendAddress = API || 'Set VITE_API_URL to your backend address'
  return <section className="phone-page">
    <div className="phone-intro"><p className="eyebrow">ANDROID COMPANION</p><h1 className="heading-1">Bring the alert to the pool deck.</h1><p className="body-6">Pair a phone with this monitoring backend. New drowning alerts sound and vibrate; with call permission enabled, the phone also calls the configured emergency contact.</p><a className="upload phone-download" href="/poolwatch-alert.apk" download>Download Android app</a><p className="meta">Android 8 or newer · allow notifications · optional call permission</p></div>
    <div className="phone-grid">
      <article className="panel phone-card"><div className="panel-title"><div><p className="eyebrow">PHONE STATUS</p><h2>{devices.length ? 'Phone connected' : 'No phone connected'}</h2></div><span className={`phone-dot ${devices.length ? 'online' : ''}`} /></div>
        {error ? <p className="phone-state error" role="status">{error}</p> : devices.length ? <ul className="phone-devices">{devices.map((device, index) => <li key={`${device.device_name}-${index}`}><strong>{device.device_name || 'Android phone'}</strong><span>Last check {new Date(device.last_seen).toLocaleTimeString()}</span></li>)}</ul> : <p className="phone-state">Open the companion app, enter the backend address and monitoring code, then choose Connect and monitor.</p>}
        <p className="phone-note">This status updates every five seconds. The phone must stay online with monitoring active.</p>
      </article>
      <article className="panel phone-card"><p className="eyebrow">PAIR THIS DEVICE</p><h2>Connect over the same Wi Fi</h2><ol className="phone-steps"><li>Run the backend on the computer that analyzes video.</li><li>Enter that computer’s local IPv4 address with port 18000 in the app.</li><li>Enter the same monitoring access code used by this website.</li><li>Allow notifications and tap the test sound before relying on a demo.</li></ol><div className="endpoint-box"><span>Configured backend</span><code>{backendAddress}</code></div><p className="phone-note">For a public server, use HTTPS. For a local demo, both devices need the same private Wi Fi network and the backend must accept local connections.</p></article>
    </div>
    <aside className="phone-limits"><strong>Prototype limits</strong><p>The companion polls for alerts about every two seconds. Network loss, disabled notifications, battery restrictions, or force stopping the app can delay or prevent an alert. Keep a trained lifeguard and established rescue procedure in place.</p></aside>
  </section>
}

function WebcamPanel({onAlert}: {onAlert: () => void}) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const sessionRef = useRef('')
  const onAlertRef = useRef(onAlert)
  onAlertRef.current = onAlert
  const mountedRef = useRef(true)
  const [active, setActive] = useState(false)
  const [detecting, setDetecting] = useState(false)
  const [sessionId, setSessionId] = useState('')
  const [frameUrl, setFrameUrl] = useState('')
  const [riskState, setRiskState] = useState('UNASSESSED')
  const [trackCount, setTrackCount] = useState(0)
  const [message, setMessage] = useState('Open the webcam, then start live detection.')
  const [analysisError, setAnalysisError] = useState('')

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      streamRef.current?.getTracks().forEach(track => track.stop())
      streamRef.current = null
      const id = sessionRef.current
      if (id) void authorizedFetch('/api/webcam/stop', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({session_id: id})}).catch(() => undefined)
    }
  }, [])

  useEffect(() => {
    if (videoRef.current) videoRef.current.srcObject = streamRef.current
  }, [active])

  async function startCamera() {
    if (!navigator.mediaDevices?.getUserMedia) {
      setMessage('Camera access is unavailable. Open this page over HTTPS or from localhost in a supported browser.')
      return
    }
    setMessage('Requesting permission to use the webcam…')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({video: true, audio: false})
      if (!mountedRef.current) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      streamRef.current = stream
      setActive(true)
      setMessage('Webcam is open. Start live detection to send sampled frames to the monitoring backend for analysis.')
    } catch (error) {
      const name = error instanceof DOMException ? error.name : ''
      setMessage(name === 'NotAllowedError'
        ? 'Camera permission was denied. Allow camera access for this site in your browser settings, then try again.'
        : name === 'NotFoundError'
          ? 'No webcam was found. Connect or enable a camera, then try again.'
          : name === 'NotReadableError'
            ? 'The webcam is busy in another app. Close that app and try again.'
            : 'Could not open the webcam. Check that it is connected and enabled.')
    }
  }

  function stopCamera() {
    stopDetection()
    streamRef.current?.getTracks().forEach(track => track.stop())
    streamRef.current = null
    setActive(false)
    setFrameUrl('')
    setMessage('Webcam stopped.')
  }

  async function startDetection() {
    setAnalysisError('')
    setMessage('Starting the detector and tracker…')
    try {
      const result = await api<{session_id: string; temporal_model_ready: boolean}>('/api/webcam/start', {method: 'POST'})
      sessionRef.current = result.session_id
      setSessionId(result.session_id)
      setRiskState('UNASSESSED')
      setTrackCount(0)
      setFrameUrl('')
      setDetecting(true)
      setMessage(result.temporal_model_ready
        ? 'Detection is running. Experimental temporal risk results are not safety validated.'
        : 'Person detection and tracking are running. Drowning alarms use repeated frame detections.')
    } catch (error) {
      setAnalysisError(error instanceof Error ? error.message : 'Could not start live detection.')
      setMessage('Live detection could not start.')
    }
  }

  function stopDetection() {
    const id = sessionRef.current
    sessionRef.current = ''
    setSessionId('')
    setDetecting(false)
    setRiskState('UNASSESSED')
    setTrackCount(0)
    setFrameUrl('')
    if (id) void authorizedFetch('/api/webcam/stop', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({session_id: id})}).catch(() => undefined)
  }

  useEffect(() => {
    if (!active || !detecting || !sessionId) return
    let live = true
    let timer = 0
    let pending = false
    const analyzeFrame = async () => {
      if (!live || pending) return
      const video = videoRef.current
      const canvas = canvasRef.current
      if (!video || !canvas || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
        timer = window.setTimeout(analyzeFrame, 350)
        return
      }
      pending = true
      try {
        const scale = Math.min(1, 960 / video.videoWidth)
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
        canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height)
        const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.72))
        if (!blob) throw new Error('Could not capture a webcam frame.')
        const response = await authorizedFetch(`/api/webcam/frame?session_id=${encodeURIComponent(sessionId)}`, {
          method: 'POST', headers: {'Content-Type': 'image/jpeg'}, body: blob,
        })
        const result = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(result.detail || `Frame analysis failed (${response.status}).`)
        if (!live) return
        setFrameUrl(`data:image/jpeg;base64,${result.frame_jpeg_base64}`)
        setRiskState(result.risk_state || 'UNASSESSED')
        setTrackCount(result.track_count || 0)
        setAnalysisError('')
        if (result.events?.length) onAlertRef.current()
      } catch (error) {
        if (live) setAnalysisError(error instanceof Error ? error.message : 'Live frame analysis failed.')
      } finally {
        pending = false
        if (live) timer = window.setTimeout(analyzeFrame, 350)
      }
    }
    void analyzeFrame()
    return () => { live = false; window.clearTimeout(timer) }
  }, [active, detecting, sessionId])

  return <section className="cctv-screen webcam-screen">
    <div className="cctv-screen-head"><div><p className="eyebrow">THIS DEVICE · LIVE ANALYSIS</p><h1>PC Webcam</h1><p>Show the webcam and analyze sampled frames in real time</p></div><span className={`camera-state ${detecting ? 'connected' : active ? 'disconnected' : 'disconnected'}`}>{detecting ? 'DETECTING' : active ? 'CAMERA ON' : 'STOPPED'}</span></div>
    <div className="webcam-controls"><div><b>Camera and detection controls</b><small>Browser permission opens the camera. During detection, sampled frames are sent to the configured backend and are not saved as video.</small></div><div className="webcam-actions">{!active ? <button className="camera-connect" onClick={() => void startCamera()}>OPEN PC WEBCAM</button> : <><button className="camera-connect" disabled={detecting} onClick={() => void startDetection()}>{detecting ? 'DETECTION RUNNING' : 'START LIVE DETECTION'}</button>{detecting && <button className="camera-disconnect" onClick={stopDetection}>STOP DETECTION</button>}<button className="camera-disconnect" onClick={stopCamera}>CLOSE CAMERA</button></>}</div></div>
    <p className={`camera-message ${active ? 'connected' : ''}`} role="status">{message}</p>
    <div className="cctv-viewer webcam-viewer" aria-label="PC webcam preview">
      {active && <video ref={videoRef} autoPlay muted playsInline aria-label="Live preview from this computer’s webcam"/>}
      {detecting && frameUrl && <img className="webcam-analysis-frame" src={frameUrl} alt={`Analyzed webcam frame. Risk ${riskState}; ${trackCount} tracked people.`}/>}
      {!active && <div className="cctv-empty"><span className="camera-pulse">◉</span><b>Webcam preview</b><small>Select “Open PC Webcam” and allow browser camera permission to begin.</small></div>}
    </div>
    <canvas ref={canvasRef} className="webcam-capture-canvas" aria-hidden="true"/>
    <div className="webcam-metrics"><div><small>TRACKED PEOPLE</small><b>{detecting ? trackCount : '—'}</b></div><div><small>TEMPORAL RISK</small><b className={riskState === 'WARNING' || riskState === 'EMERGENCY' ? 'webcam-risk-alert' : ''}>{detecting ? riskState : 'UNASSESSED'}</b></div><div><small>DETECTOR</small><b>{detecting ? 'LIVE' : 'STOPPED'}</b></div></div>
    {analysisError && <p className="camera-message error" role="alert">{analysisError}</p>}
    <div className="cctv-screen-note">Research demonstration: the model classifies swimmer states and raises sustained distress alerts. Keep a trained human supervisor watching.</div>
  </section>
}

function CctvPanel() {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [status, setStatus] = useState('not_configured')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [frameUrl, setFrameUrl] = useState('')
  const [riskState, setRiskState] = useState('UNASSESSED')
  const [trackCount, setTrackCount] = useState(0)
  const [analysisError, setAnalysisError] = useState('')

  useEffect(() => {
    void api<{status: string; risk_state?: string; track_count?: number; analysis_error?: string | null}>('/api/cctv/status').then(result => { setStatus(result.status); setRiskState(result.risk_state || 'UNASSESSED'); setTrackCount(result.track_count || 0); setAnalysisError(result.analysis_error || '') }).catch(() => setStatus('error'))
  }, [])

  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true); setStatus('connecting'); setMessage('Checking the camera login and opening its stream…')
    try {
      const result = await api<{status: string; error?: string | null; risk_state?: string; track_count?: number; analysis_error?: string | null}>('/api/cctv/connect', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({username, password}),
      })
      setStatus(result.status)
      setRiskState(result.risk_state || 'UNASSESSED'); setTrackCount(result.track_count || 0); setAnalysisError(result.analysis_error || '')
      setMessage(result.status === 'connected' ? 'Camera connected. Live frames are updating below.' : result.error || 'Connection is still starting; check camera settings if it does not connect.')
      if (result.status === 'connected') setPassword('')
    } catch (error) {
      setStatus('error')
      setMessage(error instanceof Error ? error.message : 'Could not connect to the camera.')
    } finally { setBusy(false) }
  }

  async function disconnect() {
    setBusy(true)
    try { await api('/api/cctv/disconnect', {method: 'POST'}); setStatus('disconnected'); setMessage('Camera disconnected.') }
    catch (error) { setMessage(error instanceof Error ? error.message : 'Could not disconnect the camera.') }
    finally { setBusy(false) }
  }

  useEffect(() => {
    if (status !== 'connecting' && status !== 'connected') return
    let live = true
    const poll = async () => {
      try {
        const result = await api<{status: string; error?: string | null; risk_state?: string; track_count?: number; analysis_error?: string | null}>('/api/cctv/status')
        if (!live) return
        setStatus(result.status)
        setRiskState(result.risk_state || 'UNASSESSED'); setTrackCount(result.track_count || 0); setAnalysisError(result.analysis_error || '')
        if (result.status === 'error') setMessage(result.error || 'Camera stream failed.')
      } catch { /* The API connection banner reports backend availability. */ }
    }
    const timer = window.setInterval(() => void poll(), 800)
    return () => { live = false; window.clearInterval(timer) }
  }, [status])

  useEffect(() => {
    if (status !== 'connected') return
    let live = true
    let previous = ''
    let requestPending = false
    const fetchFrame = async () => {
      if (requestPending) return
      requestPending = true
      try {
        const response = await authorizedFetch('/api/cctv/frame', {cache: 'no-store'})
        if (!response.ok) return
        const next = URL.createObjectURL(await response.blob())
        if (!live) { URL.revokeObjectURL(next); return }
        if (previous) URL.revokeObjectURL(previous)
        previous = next; setFrameUrl(next)
      } catch { /* Status remains visible; retry on the next frame tick. */ }
      finally { requestPending = false }
    }
    void fetchFrame()
    const timer = window.setInterval(() => void fetchFrame(), 250)
    return () => { live = false; window.clearInterval(timer); if (previous) URL.revokeObjectURL(previous) }
  }, [status])

  return <section className="cctv-screen">
    <div className="cctv-screen-head"><div><p className="eyebrow">LIVE CAMERA MONITOR</p><h1>Pool CCTV</h1><p>Live stream and camera sign-in</p></div><span className={`camera-state ${status}`}>{status.replace('_', ' ').toUpperCase()}</span></div>
    <div className="cctv-login-panel"><form className="cctv-login" onSubmit={connect}>
      <label>USERNAME<input value={username} onChange={event => setUsername(event.target.value)} autoComplete="username" aria-label="Camera username"/></label>
      <label>PASSWORD<input type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" aria-label="Camera password"/></label>
      <button className="camera-connect" disabled={busy}>{busy ? 'CONNECTING…' : 'SIGN IN TO CAMERA'}</button>
      <button className="camera-disconnect" type="button" disabled={busy || status !== 'connected'} onClick={() => void disconnect()}>DISCONNECT</button>
    </form><small>Camera login is sent to the local app and held in memory only. Use a camera you own or are authorized to access.</small></div>
    {message && <p className={`camera-message ${status}`}>{message}</p>}
    <div className="cctv-viewer" aria-label="Live CCTV footage">
      {status === 'connected' && frameUrl ? <img src={frameUrl} alt="Live frame from connected CCTV camera"/> : <div className="cctv-empty"><span className="camera-pulse">◉</span><b>{status === 'connecting' ? 'Connecting to camera…' : status === 'not_configured' ? 'Camera address needs setup' : status === 'error' ? 'Camera connection failed' : 'Live footage will appear here'}</b><small>{status === 'not_configured' ? 'The camera RTSP address and stream path must be configured for this project before sign-in can connect.' : 'Keep this page open while viewing the feed.'}</small></div>}
    </div>
    <div className="status-line"><span>Live tracks</span><b>{status === 'connected' ? trackCount : '—'}</b></div>
    <div className="status-line"><span>Temporal state</span><b>{status === 'connected' ? riskState : 'UNASSESSED'}</b></div>
    {analysisError && <p className="camera-message error">{analysisError}</p>}
    <div className="cctv-screen-note">Live detection classifies swimming, struggling, and drowning in sampled frames. Maintain continuous human supervision.</div>
  </section>
}

function Monitor({ job, incidents, health, busy, onUpload, onViewAll, soundEnabled, onToggleSound, onTestBuzzer }: {
  job: Job; incidents: Incident[]; health: any; busy: boolean;
  onUpload: (event: ChangeEvent<HTMLInputElement>) => void; onViewAll: () => void;
  soundEnabled: boolean; onToggleSound: () => void; onTestBuzzer: () => void;
}) {
  const processing = job.status === 'processing'
  const queued = job.status === 'queued'
  const complete = job.status === 'completed'
  return <section className="monitor">
    <div className="monitor-title"><div><p className="eyebrow">VIDEO MONITOR / TRACKING VIEW</p><h1>{processing ? 'Live analysis' : queued ? 'Analysis queued' : complete ? 'Analysis result' : 'Analysis failed'}</h1><p className="lead monitor-filename">{job.filename}</p></div><div className="monitor-actions"><label className={`upload upload-small ${busy ? 'disabled' : ''}`}><input type="file" accept="video/*,.mp4,.mov,.avi,.mkv,.webm" disabled={busy} onChange={onUpload}/><span>{busy ? 'UPLOADING…' : '＋ NEW VIDEO'}</span></label><button className="text-button" onClick={onViewAll}>ALL VIDEOS</button></div></div>
    {(processing || queued) && <div className="monitor-progress"><div className="progress-label"><span>{queued ? 'Waiting for the video worker to start' : 'Analyzing frames · live tracking updates as each frame is processed'}</span><b>{Math.round(job.progress || 0)}%</b></div><div className="progress"><i style={{ width: `${job.progress || 0}%` }}/></div></div>}
    <div className="monitor-layout"><div className="monitor-main">
      {processing || queued ? <LivePreview jobId={job.id} active={processing}/> : complete ? <ProtectedVideo jobId={job.id}/> : <div className="failure"><b>Analysis could not finish</b><p>{job.error}</p><p className="subtle">Check that trained YOLO weights are installed and configured.</p></div>}
      <div className="metrics monitor-metrics"><div><small>{complete ? 'FRAMES' : 'PROGRESS'}</small><b>{complete ? job.summary?.frames_processed ?? '—' : `${Math.round(job.progress || 0)}%`}</b></div><div><small>{complete ? 'TRACKS SEEN' : 'TRACKING'}</small><b>{complete ? job.summary?.tracks_seen ?? '—' : job.summary?.tracks_seen ?? 'ACTIVE'}</b></div><div><small>WARNINGS</small><b>{incidents.length}</b></div><div><small>POSE</small><b>{complete ? job.summary?.pose_available ? `${job.summary.pose_detections ?? 0}` : 'OFF' : health?.pose_enabled ? 'ON' : 'OFF'}</b></div></div>
      {complete && <p className="subtle">{job.summary?.risk_assessed
        ? 'The temporal risk classifier ran for this video. Its predictions are experimental and are not validated for safety use.'
        : job.summary?.risk_reason || 'Temporal risk was not assessed for this video.'}</p>}
    </div><aside className="monitor-side"><div className="panel monitor-status"><div className="panel-title"><div><p className="eyebrow">SYSTEM STATUS</p><h2>Detector states</h2></div></div><div className="status-line"><span>Frame detector</span><b className="muted">{health?.detector_weights_available ? 'CONFIGURED' : 'NOT INSTALLED'}</b></div><div className="status-line"><span>Person tracking</span><b>DeepSORT</b></div><div className="status-line"><span>Live CCTV preview</span><b className={health?.cctv_enabled ? '' : 'muted'}>{health?.cctv_enabled ? 'CONNECTED · PREVIEW' : 'NOT CONNECTED'}</b></div><p className="note">Sustained drowning detections create an emergency alarm. Keep a human supervisor watching.</p></div>
      <div className="panel monitor-events"><div className="panel-title"><div><p className="eyebrow">THIS VIDEO</p><h2>Warnings</h2></div><div className="event-tools"><button className={`sound-toggle ${soundEnabled ? 'active' : 'sound-off'}`} aria-pressed={soundEnabled} title={soundEnabled ? 'Alert tones are armed' : 'Click to arm browser alert tones'} onClick={onToggleSound}>ALARM {soundEnabled ? 'ON' : 'OFF · ARM'}</button><button className="sound-test" onClick={onTestBuzzer}>TEST BUZZER</button><span className="count">{incidents.length}</span></div></div>{incidents.length === 0 ? <div className="empty compact"><strong>{processing ? 'Watching for swimmer distress' : 'No detector alerts recorded'}</strong><p>Sustained drowning detections trigger the browser alarm.</p></div> : <div className="incident-list">{incidents.slice(0, 12).map(i => <div className="incident" key={i.id}><span className={i.state === 'EMERGENCY' ? 'incident-icon emergency' : 'incident-icon'}>!</span><div><b>{i.class_name || i.state} · {i.state}</b><small>Track {i.track_id} · {i.timestamp_seconds.toFixed(1)} sec</small></div></div>)}</div>}</div></aside></div>
  </section>
}

function LivePreview({ jobId, active }: { jobId: string; active: boolean }) {
  const [frameUrl, setFrameUrl] = useState('')
  const [frameTime, setFrameTime] = useState<number | null>(null)
  useEffect(() => {
    let mounted = true
    let currentUrl = ''
    let inFlight = false
    const fetchFrame = async () => {
      if (inFlight) return
      inFlight = true
      try {
        const response = await authorizedFetch(`/api/jobs/${jobId}/preview`, { cache: 'no-store' })
        if (!response.ok) return
        const nextUrl = URL.createObjectURL(await response.blob())
        if (!mounted) { URL.revokeObjectURL(nextUrl); return }
        if (currentUrl) URL.revokeObjectURL(currentUrl)
        currentUrl = nextUrl
        setFrameUrl(nextUrl)
        setFrameTime(Date.now())
      } catch { /* The first analyzed frame may not be ready yet. */ }
      finally { inFlight = false }
    }
    void fetchFrame()
    const timer = active ? window.setInterval(() => void fetchFrame(), 400) : undefined
    return () => {
      mounted = false
      if (timer) window.clearInterval(timer)
      if (currentUrl) URL.revokeObjectURL(currentUrl)
    }
  }, [jobId, active])
  return <div className="preview-wrap"><div className="preview-heading"><span><b>TRACKING VIEW</b><small>Annotated frames · boxes show detected people · IDs follow tracks</small></span><span className={active ? 'preview-live' : 'preview-live final'}>{frameTime ? active ? 'LIVE · UPDATING' : 'LAST FRAME' : active ? 'STARTING' : 'PREVIEW'}</span></div>
    {frameUrl ? <img className="tracking-preview" src={frameUrl} alt="Latest annotated frame showing detected and tracked swimmers"/> : <div className="preview-placeholder"><span className="preview-spinner"/><b>{active ? 'Starting video analysis…' : 'No annotated frame available'}</b><small>{active ? 'The live tracking view will appear as soon as the first frame is processed.' : 'Upload a video to see detections and tracking IDs here.'}</small></div>}
  </div>
}

function ProtectedVideo({jobId}: {jobId: string}) {
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    setUrl('')
    setError('')
    void api<{url: string}>(`/api/jobs/${jobId}/video-ticket`, {method: 'POST'}).then(result => {
      if (live) setUrl(apiUrl(result.url))
    }).catch(reason => {
      if (live) setError(reason instanceof Error ? reason.message : 'Could not open the analyzed video.')
    })
    return () => { live = false }
  }, [jobId, attempt])
  return url && !error ? <video className="monitor-video" controls preload="metadata" src={url} onError={() => setError('The processed video could not be streamed. Check that the backend is online, then retry.')}/> : <div className="preview-placeholder"><b>{error ? 'Analyzed video unavailable' : 'Preparing analyzed video…'}</b>{error && <><small>{error}</small><button className="camera-connect" onClick={() => setAttempt(value => value + 1)}>RETRY VIDEO</button></>}</div>
}
