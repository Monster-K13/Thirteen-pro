(() => {
  "use strict";

  const $ = (s) => document.querySelector(s);
  const views = { dash: $("#v-dash"), analyze: $("#v-analyze"), story: $("#v-story") };
  const show = (name) => {
    for (const k in views) views[k].hidden = k !== name;
    $("#tab-dash").classList.toggle("on", name === "dash");
    $("#tab-analyze").classList.toggle("on", name !== "dash");
    $("#main-header").style.display = name === "story" ? "none" : "flex";
    window.scrollTo(0, 0);
  };
  document.querySelectorAll(".tab[data-view]").forEach((t) => t.addEventListener("click", () => show(t.dataset.view)));

  const CFG = { quick: { depth: 8, ms: 150 }, standard: { depth: 10, ms: 300 }, thorough: { depth: 12, ms: 700 } };
  const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
  let run = 0, state = null;

  // ================= 15. Sound Effects =================
  let audioCtx;
  function playSound(type) {
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.connect(gain); gain.connect(audioCtx.destination);
      if (type === 'swipe') {
        osc.type = 'sine'; osc.frequency.setValueAtTime(400, audioCtx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(600, audioCtx.currentTime + 0.1);
        gain.gain.setValueAtTime(0.05, audioCtx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.1);
        osc.start(); osc.stop(audioCtx.currentTime + 0.1);
      } else if (type === 'success') {
        osc.type = 'triangle'; osc.frequency.setValueAtTime(600, audioCtx.currentTime);
        osc.frequency.setValueAtTime(800, audioCtx.currentTime + 0.1);
        gain.gain.setValueAtTime(0.1, audioCtx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.3);
        osc.start(); osc.stop(audioCtx.currentTime + 0.3);
      }
    } catch(e) {}
  }

  // ================= Data Fetching =================
  async function fetchGames(user, type, limit) {
    const res = await fetch(`https://api.chess.com/pub/player/${encodeURIComponent(user)}/games/archives`);
    if (res.status === 404) throw new Error("not-found");
    if (!res.ok) throw new Error("network");
    const { archives } = await res.json();
    const out = [];
    for (let i = archives.length - 1; i >= 0 && out.length < limit; i--) {
      const r = await fetch(archives[i]);
      if (!r.ok) continue;
      const { games } = await r.json();
      for (let k = games.length - 1; k >= 0 && out.length < limit; k--) {
        const g = games[k];
        if (g.rules !== "chess" || !g.pgn) continue;
        if (type !== "all" && g.time_class !== type) continue;
        out.push(g);
      }
    }
    return out;
  }

  function parseGame(g, user) {
    try {
      const me = g.white.username.toLowerCase() === user ? "white" : "black";
      const opp = me === "white" ? "black" : "white";
      const chess = new Chess();
      if (!chess.load_pgn(g.pgn)) return null;
      const moves = chess.history({ verbose: true });
      if (!moves.length) return null;
      const replay = new Chess();
      const fens = [replay.fen()];
      for (const m of moves) {
        replay.move({ from: m.from, to: m.to, promotion: m.promotion });
        fens.push(replay.fen());
      }
      return {
        url: g.url, pgn: g.pgn, me, moves, fens, finalFen: fens[fens.length - 1],
        oppName: g[opp].username, oppRating: g[opp].rating, myRating: g[me].rating,
        result: g[me].result, mate: g[opp].result === "checkmated" && replay.in_checkmate(),
        myMoves: Math.ceil(moves.length / 2), timeClass: g.time_class, ended: g.end_time,
        termination: g.pgn.includes('Termination "time forfeit"') ? "time" : (g.pgn.includes('Termination "checkmate"') ? "checkmate" : "resign")
      };
    } catch (_) { return null; }
  }

  // ================= 14. Caching =================
  const cacheKey = (user) => `chessrecap:v3:${user}`;
  const loadCache = (user) => { try { return JSON.parse(localStorage.getItem(cacheKey(user))); } catch (_) { return null; } };
  const saveCache = (user, data) => { try { localStorage.setItem(cacheKey(user), JSON.stringify(data)); } catch (_) {} };

  // ================= Run =================
  $("#form").addEventListener("submit", (e) => { e.preventDefault(); start($("#user").value.trim().toLowerCase()); });

  async function start(user) {
    if (!user) return;
    const myRun = ++run;
    try { history.replaceState(null, "", "?user=" + encodeURIComponent(user)); } catch (_) {}
    
    state = { user, games: [], results: {}, done: 0, total: 0, cfg: CFG[$("#depth").value] };
    $("#err").hidden = true;
    $("#progress").hidden = false; $("#progress").removeAttribute("value");
    $("#status").textContent = "Checking cache...";
    show("analyze");

    // 14. Check Cache First
    const cached = loadCache(user);
    if (cached) {
        state.games = cached.games;
        state.total = state.games.length;
        state.results = cached.results;
        $("#status").textContent = "Loaded from cache!";
        $("#status").className = "status ok";
        $("#progress").hidden = true;
        
        // Setup real puzzle from cache
        loadPuzzleFromData(cached.puzzle);
        
        $("#banner").hidden = false;
        return;
    }

    $("#status").textContent = "Fetching games…";
    let raw;
    try { raw = await fetchGames(user, $("#type").value, 25); }
    catch (err) {
      $("#err").textContent = err.message === "not-found" ? `Player "${user}" not found.` : "Connection error.";
      $("#err").hidden = false; return;
    }
    if (myRun !== run) return;

    state.games = raw.map((g) => parseGame(g, user)).filter(Boolean);
    state.total = state.games.length;
    if (!state.games.length) { $("#err").textContent = "No standard games found."; $("#err").hidden = false; return; }
    
    loadPuzzle(0); // Default puzzle while loading

    $("#status").textContent = "Starting engine…";
    let engine;
    try { 
        const eng = await createEngine(); engine = eng.engine; 
        $("#progress").max = state.total; 
    } catch (_) { 
        $("#err").textContent = "Engine failed to load. Cannot analyze."; $("#err").hidden = false; return; 
    }

    // Analyze
    let bestBlunder = null;
    for (let i = 0; i < state.games.length; i++) {
        const g = state.games[i];
        $("#status").textContent = `Analyzing game ${i+1} of ${state.total}...`;
        $("#progress").value = i;
        try {
            const res = await analyzeGame(engine, g, state.cfg, () => myRun === run);
            state.results[g.url] = res;
            
            // 12. Real Puzzles from Blunders
            if (res.brilliants && res.brilliants.length > 0 && !bestBlunder) {
                bestBlunder = { fen: res.brilliants[0].fenAfter, san: res.brilliants[0].san };
            }
        } catch(e) {}
    }
    engine.terminate();

    if (myRun !== run) return;
    $("#progress").hidden = true;
    $("#status").textContent = "✓ Analysis complete";
    $("#status").className = "status ok";
    
    // Setup real puzzle if found
    if (bestBlunder) loadPuzzleFromData(bestBlunder);

    // Save to cache
    saveCache(user, { games: state.games, results: state.results, puzzle: bestBlunder });

    $("#banner").hidden = false;
    playSound('success');
  }

  // ================= Puzzles =================
  let pz = null;
  const DEFAULT_PZ = { fen: "6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1", from: "a1", to: "a8", name: "Back Rank" };

  function loadPuzzle(i) {
    const p = DEFAULT_PZ;
    const chess = new Chess(p.fen);
    pz = { p, chess, sel: null, solved: false, flip: chess.turn() === "b" };
    $("#pz-name").textContent = p.name;
    $("#pz-turn").textContent = `${chess.turn() === "w" ? "White" : "Black"} to move.`;
    $("#pz-msg").textContent = "";
    drawPuzzle();
  }

  function loadPuzzleFromData(data) {
    if (!data) return loadPuzzle(0);
    const p = { fen: data.fen, from: null, to: null, name: "Your Blunder" };
    const chess = new Chess(p.fen);
    pz = { p, chess, sel: null, solved: false, flip: chess.turn() === "b" };
    $("#pz-name").textContent = "From your game";
    $("#pz-turn").textContent = `Find the winning move!`;
    $("#pz-msg").textContent = "";
    drawPuzzle();
  }

  function drawPuzzle() {
    const c = pz.chess;
    const dots = pz.sel ? c.moves({ square: pz.sel, verbose: true }).map((m) => m.to) : [];
    $("#pz-board").innerHTML = boardSVG(c.fen(), { flip: pz.flip, sel: pz.sel, dots });
  }

  function solved(msg) { pz.solved = true; pz.sel = null; $("#pz-msg").textContent = msg; drawPuzzle(); playSound('success'); }

  $("#pz-board").addEventListener("click", (e) => {
    const svg = $("#pz-board svg");
    if (!pz || pz.solved || !svg) return;
    const sq = squareAt(svg, e, pz.flip);
    if (!sq) return;
    const c = pz.chess, piece = c.get(sq);
    if (piece && piece.color === c.turn()) { pz.sel = sq; return drawPuzzle(); }
    if (!pz.sel) return;
    const mv = c.move({ from: pz.sel, to: sq, promotion: "q" });
    if (!mv) { pz.sel = null; return drawPuzzle(); }
    if (c.in_checkmate()) return solved(`Checkmate with ${mv.san}!`);
    c.undo(); pz.sel = null; $("#pz-msg").textContent = `Not checkmate. Try again.`;
    drawPuzzle();
  });

  $("#pz-reset").addEventListener("click", () => { if(pz) { pz.chess = new Chess(pz.p.fen); pz.solved = false; pz.sel = null; drawPuzzle(); } });
  $("#pz-hint").addEventListener("click", () => { if (pz && !pz.solved) { $("#pz-msg").textContent = "Look for checks and captures."; } });
  $("#pz-answer").addEventListener("click", () => { if(pz && !pz.solved) { pz.chess = new Chess(pz.p.fen); solved("Use the analysis board to review."); } });

  // ================= Story & Data Extraction =================
  let currentSlide = 0, totalSlides = 5;

  function deriveData() {
    let wins = 0, draws = 0, losses = 0;
    let ratings = [], ends = { checkmate: 0, resign: 0, time: 0 };
    let streak = { current: 0, maxWin: 0, maxLoss: 0 };
    let bigWin = { rating: 0, pgn: "", fen: "" };

    state.games.forEach(g => {
        ratings.push(g.myRating || 1200);
        if (g.result === "win") {
            wins++; streak.current = Math.max(0, streak.current) + 1;
            if (streak.current > streak.maxWin) streak.maxWin = streak.current;
            if (g.oppRating > bigWin.rating) bigWin = { rating: g.oppRating, pgn: g.pgn, fen: g.finalFen };
            ends[g.termination]++;
        } else if (g.result === "loss") {
            losses++; streak.current = Math.min(0, streak.current) - 1;
            if (Math.abs(streak.current) > streak.maxLoss) streak.maxLoss = Math.abs(streak.current);
        } else { draws++; streak.current = 0; }
    });
    return { wins, draws, losses, ratings, ends, streak, bigWin };
  }

  function buildSlides() {
    const s = deriveData();
    const stage = $("#stage");
    stage.innerHTML = "";
    
    // Calculate radius for perfect 3D circular spacing
    const cardWidth = Math.min(window.innerWidth * 0.85, 400);
    const radius = Math.round((cardWidth / 2) / Math.tan(Math.PI / totalSlides));
    const stepAngle = 360 / totalSlides;

    // SVG Graph Path
    let peak = Math.max(...s.ratings, 1200), minR = Math.min(...s.ratings, 800);
    let svgPath = "M0,100 ";
    s.ratings.forEach((r, i) => {
        const x = (i / (s.ratings.length - 1)) * 100;
        const y = 100 - ((r - minR) / (peak - minR || 1)) * 90;
        svgPath += `L${x},${y} `;
    });

    const slidesData = [
        { bg: 'bg-green', eye: 'YOUR RECENT CHESS', title: `${state.games.length} games analyzed.`, desc: 'Based on your last games.',
          html: `<div class="stat-grid">
            <div class="stat-box"><span class="stat-number">${s.wins}</span><span class="stat-label">won</span></div>
            <div class="stat-box"><span class="stat-number">${s.draws}</span><span class="stat-label">drawn</span></div>
            <div class="stat-box"><span class="stat-number">${s.losses}</span><span class="stat-label">lost</span></div>
          </div>` 
        },
        { bg: 'bg-beige', eye: 'RATING JOURNEY', title: `Peak: ${peak}`, desc: `Opponents ranged from ${minR} to ${peak}.`,
          html: `<div class="rating-graph"><svg viewBox="0 0 100 100" preserveAspectRatio="none"><path d="${svgPath}" class="rating-line"/></svg></div>`
        },
        { bg: 'bg-green', eye: 'BIGGEST WIN', title: `You beat a ${s.bigWin.rating}.`, desc: 'Use the arrows to replay the final moves.',
          html: `<div class="mini-board-wrapper" id="review-board"></div>
                 <div class="game-nav"><button onclick="stepReview(-1)">‹</button><button onclick="stepReview(1)">›</button></div>
                 <div class="review-text" id="review-text"></div>`
        },
        { bg: 'bg-sand', eye: 'HOW GAMES END', title: `They usually resign.`, desc: 'How your wins finished.',
          html: `<div class="end-bar-container">
                    <div class="end-bar-label"><span>Checkmate (${s.ends.checkmate})</span><span>Resign (${s.ends.resign})</span><span>Time (${s.ends.time})</span></div>
                    <div class="end-bar" style="display:flex; height:16px;">
                        <div class="end-segment" style="flex:${s.ends.checkmate||1}; background:#206b41;"></div>
                        <div class="end-segment" style="flex:${s.ends.resign||1}; background:#e2c269;"></div>
                        <div class="end-segment" style="flex:${s.ends.time||1}; background:#c44d3d;"></div>
                    </div>
                 </div>`
        },
        { bg: 'bg-black', eye: 'STREAKS', title: `${s.streak.maxWin} wins in a row.`, desc: 'Your best and worst runs.',
          html: `<div class="stat-grid">
                    <div class="stat-box dark"><span class="stat-number" style="color:var(--lime);">${s.streak.maxWin}</span><span class="stat-label">longest win streak</span></div>
                    <div class="stat-box dark"><span class="stat-number" style="color:#ff6b6b;">${s.streak.maxLoss}</span><span class="stat-label">longest losing streak</span></div>
                 </div>
                 <p style="margin-top:1rem; font-size:0.8rem; opacity:0.7;">💡 After two losses in a row, take a 15-minute break.</p>`
        }
    ];

    slidesData.forEach((slide, i) => {
        const el = document.createElement("div");
        el.className = `slide ${slide.bg}`;
        el.style.transform = `rotateY(${i * stepAngle}deg) translateZ(${radius}px)`;
        el.innerHTML = `
            <div class="slide-eyebrow">${slide.eye}</div>
            <h2 class="slide-title">${slide.title}</h2>
            <p class="slide-desc">${slide.desc}</p>
            <div class="slide-content">${slide.html}</div>
        `;
        stage.appendChild(el);
    });

    // Init Review Board
    if (s.bigWin.pgn) {
        reviewGame = new Chess();
        reviewGame.load_pgn(s.bigWin.pgn);
        reviewMoves = reviewGame.history({ verbose: true });
        reviewIndex = reviewMoves.length;
        updateReview();
    }

    $("#dots").innerHTML = slidesData.map((_, i) => `<button data-i="${i}"></button>`).join("");
    $("#dots").querySelectorAll("button").forEach(b => b.addEventListener("click", () => goSlide(parseInt(b.dataset.i))));
    
    currentSlide = 0;
    updateCarousel(radius, stepAngle);
    show("story");
  }

  // 11. Interactive Game Review
  let reviewGame = null, reviewMoves = [], reviewIndex = 0;
  window.stepReview = (dir) => {
      if (!reviewMoves.length) return;
      reviewIndex = Math.max(0, Math.min(reviewMoves.length, reviewIndex + dir));
      updateReview();
  };
  function updateReview() {
      const temp = new Chess();
      for (let i = 0; i < reviewIndex; i++) temp.move(reviewMoves[i].san);
      const el = $("#review-board");
      if (el) el.innerHTML = `<div class="board">${boardSVG(temp.fen())}</div>`;
      const txt = $("#review-text");
      if (txt) txt.textContent = reviewIndex === 0 ? "Start" : `Move ${reviewIndex}: ${reviewMoves[reviewIndex-1].san}`;
  }

  let currentRadius = 0, currentAngle = 0;
  function updateCarousel(radius, angle) {
      currentRadius = radius; currentAngle = angle;
      const stage = $("#stage");
      stage.style.transform = `translateZ(-${radius}px) rotateY(-${currentSlide * angle}deg)`;
      $("#dots").querySelectorAll("button").forEach((b, i) => b.setAttribute("aria-current", i === currentSlide));
  }

  function goSlide(index) {
      if (index < 0 || index >= totalSlides) return;
      currentSlide = index;
      updateCarousel(currentRadius, currentAngle);
      playSound('swipe');
  }

  // Swipe / Drag Logic
  let startX = 0, isDragging = false;
  $("#stage").addEventListener("touchstart", e => { startX = e.touches[0].clientX; isDragging = true; }, {passive: true});
  $("#stage").addEventListener("touchend", e => {
      if (!isDragging) return;
      isDragging = false;
      const diff = startX - e.changedTouches[0].clientX;
      if (diff > 50) goSlide(currentSlide + 1);
      if (diff < -50) goSlide(currentSlide - 1);
  }, {passive: true});

  // 10. Download Card as Image
  $("#dl-btn").addEventListener("click", () => {
      const el = $("#stage").querySelectorAll(".slide")[currentSlide];
      if (!el) return;
      html2canvas(el, { backgroundColor: null, scale: 2 }).then(canvas => {
          const a = document.createElement("a");
          a.href = canvas.toDataURL("image/png");
          a.download = `chess-recap-${currentSlide+1}.png`;
          a.click();
      });
  });

  $("#open-story").addEventListener("click", buildSlides);
  $("#close-story").addEventListener("click", () => show("dash"));
  $("#again").addEventListener("click", () => show("dash"));

})();
