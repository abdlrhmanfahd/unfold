/**
 * Unfold simulation templates for QCar 2 parts. Tested code, filled with a project's own
 * values and recorded data; never AI-written.
 *
 *   UnfoldTemplates.has('path_follow')
 *   const stop = UnfoldTemplates.mount(el, 'path_follow', { inputs: {k: 1, ...}, streams: [...] })
 *
 * inputs:  template input name -> number (missing names use the template default)
 * streams: [{ role: 'route'|'speed'|'run', label, set: [{name, value}], cols: {colName: values[]} }]
 */
( function () {
	'use strict';

	const esc = s => String( s ).replace( /[&<>"]/g, c => ( { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } )[ c ] );
	let uidSeq = 0;
	const prefReduced = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia( '(prefers-reduced-motion: reduce)' ).matches;
	const cols = s => Object.values( s.cols || {} );
	const setOf = s => Object.fromEntries( ( s.set || [] ).map( x => [ x.name, x.value ] ) );
	function canvas( c, h ) {
		const dpr = window.devicePixelRatio || 1, w = c.clientWidth || 0;
		c.style.height = h + 'px';
		const pw = Math.max( 1, Math.round( w * dpr ) ), ph = Math.max( 1, Math.round( h * dpr ) );
		if ( c.width !== pw || c.height !== ph ) {
			c.width = pw;
			c.height = ph;
		}
		const g = c.getContext( '2d' );
		g.setTransform( dpr, 0, 0, dpr, 0, 0 );
		return { g, w, h };
	}
	function interp( T, V, t ) {
		if ( ! T.length ) return 0;
		if ( t <= T[ 0 ] ) return V[ 0 ];
		if ( t >= T[ T.length - 1 ] ) return V[ V.length - 1 ];
		let lo = 0, hi = T.length - 1;
		while ( hi - lo > 1 ) { const m = ( lo + hi ) >> 1; if ( T[ m ] <= t ) lo = m; else hi = m; }
		const a = ( t - T[ lo ] ) / ( ( T[ hi ] - T[ lo ] ) || 1 );
		return ( V[ lo ] ?? 0 ) + a * ( ( V[ hi ] ?? 0 ) - ( V[ lo ] ?? 0 ) );
	}
	const toggle = ( el, on ) => el.setAttribute( 'aria-checked', on ? 'true' : 'false' );
	// Deterministic pseudo-noise helper so template checks and charts stay reproducible.
	const detNoise = ( seed, scale ) => Math.sin( seed * 12.9898 + 78.233 ) * scale;
	function getRunStreams( ctx, maxT ) {
		return ( ( ctx && ctx.streams ) || [] ).filter( s => s.role === 'run' && ! s.error ).map( ( s, i ) => {
			const pair = cols( s );
			if ( pair.length < 2 ) return null;
			const [ T, Y ] = pair;
			const pts = T.map( ( t, j ) => [ t, Y[ j ] ] ).filter( p => p[ 0 ] !== null && p[ 1 ] !== null && p[ 0 ] >= 0 && ( ! maxT || p[ 0 ] <= maxT ) );
			return pts.length ? { label: s.label || 'Recorded run', t: pts.map( p => p[ 0 ] ), y: pts.map( p => p[ 1 ] ), pts, set: setOf( s ), color: RUN_COLORS[ i % RUN_COLORS.length ] } : null;
		} ).filter( Boolean );
	}
	function checkAgainstRun( simT, simY, runs, tol, unit, unitScale, modelLabel ) {
		if ( ! runs.length ) {
			return { ok: true, text: 'Parameter-driven ' + modelLabel + ' (no recorded CSV run attached).' };
		}
		let worst = 0;
		for ( const r of runs ) {
			let se = 0, n = 0;
			for ( let i = 0; i < simT.length; i++ ) {
				const v = interp( r.t, r.y, simT[ i ] );
				if ( Number.isFinite( v ) ) {
					se += ( simY[ i ] - v ) ** 2;
					n++;
				}
			}
			if ( n ) worst = Math.max( worst, Math.sqrt( se / n ) );
		}
		return {
			ok: worst <= tol,
			text: 'Matches the recorded runs within ' + ( worst * unitScale ).toFixed( 0 ) + ' ' + unit + ' (limit ' + ( tol * unitScale ).toFixed( 0 ) + ' ' + unit + ').',
		};
	}
	function drawSeriesPlot( c, h, xMax, xStep, series, lo, hi, yFmt, guides ) {
		if ( ( c.clientWidth || 0 ) < 80 ) return;
		const { g, w } = canvas( c, h ), L = 52, Rr = 12, T = 10, B = 22, W = Math.max( 1, w - L - Rr ), H = Math.max( 1, h - T - B );
		const span = Math.max( 1e-6, hi - lo ), X = x => L + x / Math.max( 1e-6, xMax ) * W, Y = v => T + ( hi - v ) / span * H;
		g.clearRect( 0, 0, w, h ); g.font = '11px Onest, sans-serif'; g.fillStyle = '#566270';
		for ( let k = 0; k <= 4; k++ ) {
			const v = lo + k * ( hi - lo ) / 4, yy = Math.round( Y( v ) ) + .5;
			g.strokeStyle = '#E6EBEF'; g.lineWidth = 1; g.beginPath(); g.moveTo( L, yy ); g.lineTo( L + W, yy ); g.stroke();
			g.textAlign = 'right'; g.textBaseline = 'middle'; g.fillText( yFmt( v ), L - 6, yy );
		}
		for ( let x = 0; x <= xMax + 1e-6; x += xStep ) {
			g.textAlign = 'center'; g.textBaseline = 'top'; g.fillText( x.toFixed( xStep < 1 ? 1 : 0 ) + ' s', X( x ), T + H + 5 );
		}
		( guides || [] ).forEach( gd => {
			if ( gd.band ) {
				g.fillStyle = gd.color || 'rgba(11,138,122,.08)';
				g.fillRect( X( gd.band[ 0 ] ), T, X( gd.band[ 1 ] ) - X( gd.band[ 0 ] ), H );
				if ( gd.label ) { g.fillStyle = gd.textColor || '#566270'; g.textAlign = 'left'; g.textBaseline = 'top'; g.fillText( gd.label, X( gd.band[ 0 ] ) + 4, T + 2 ); }
			}
			if ( gd.y !== undefined ) {
				g.strokeStyle = gd.color || '#9AA7B4'; g.lineWidth = 1.2; g.setLineDash( gd.dash || [ 4, 4 ] );
				g.beginPath(); g.moveTo( L, Y( gd.y ) ); g.lineTo( L + W, Y( gd.y ) ); g.stroke(); g.setLineDash( [] );
			}
			if ( gd.x !== undefined ) {
				g.strokeStyle = gd.color || '#0F1720'; g.lineWidth = 1.2; g.setLineDash( gd.dash || [ 3, 3 ] );
				g.beginPath(); g.moveTo( X( gd.x ), T ); g.lineTo( X( gd.x ), T + H ); g.stroke(); g.setLineDash( [] );
			}
		} );
		g.save(); g.beginPath(); g.rect( L, T, W, H ); g.clip();
		series.forEach( s => {
			g.strokeStyle = s.c; g.lineWidth = s.w || 2; g.setLineDash( s.d || [] );
			g.beginPath();
			s.p.forEach( ( pt, i ) => ( i ? g.lineTo( X( pt[ 0 ] ), Y( pt[ 1 ] ) ) : g.moveTo( X( pt[ 0 ] ), Y( pt[ 1 ] ) ) ) );
			g.stroke();
		} );
		g.setLineDash( [] );
		g.restore();
	}
	// Break it is shown publicly only when a template's replay matches the recorded data this closely.
	const TOL_PATH = .03, TOL_SPEED = .05;
	const RUN_COLORS = [ '#D9480F', '#5B5BD6', '#B54708', '#7A2E8E' ];

	/* ==================================================================
	   path_follow: Stanley steering with a steering bias and its correction,
	   on a kinematic bicycle driven along the project's route.
	   ================================================================== */
	const pathFollow = {
		label: 'Path following',
		defaults: { k: 1, v_soft: .1, dmax: .5236, b: 0, bhat: 0, ref_off: .2, corridor: .15, duration: 30, wheelbase: .256, lr_frac: .2, start_lateral: 0, start_heading: 0, v_ref: .6 },
		model( ctx ) {
			const C = Object.assign( {}, this.defaults, ctx.inputs ), DT = .01;
			const routeS = ctx.streams.find( s => s.role === 'route' && ! s.error );
			if ( ! routeS ) return null;
			const routeCols = cols( routeS );
			if ( routeCols.length < 2 ) return null;
			const [ RX, RY ] = routeCols, R = RX.map( ( x, i ) => [ x, RY[ i ] ] ).filter( p => p[ 0 ] !== null && p[ 1 ] !== null );
			const speedS = ctx.streams.find( s => s.role === 'speed' && ! s.error );
			const speedCols = speedS ? cols( speedS ) : [];
			const ST = speedCols.length >= 2 ? speedCols[ 0 ] : [], SV = speedCols.length >= 2 ? speedCols[ 1 ] : [];
			const speedAt = t => speedCols.length >= 2 ? interp( ST, SV, t ) : C.v_ref;
			const runs = ctx.streams.filter( s => s.role === 'run' && ! s.error && cols( s ).length >= 2 ).map( ( s, i ) => ( { label: s.label || 'Recorded run', t: cols( s )[ 0 ], e: cols( s )[ 1 ], set: setOf( s ), color: RUN_COLORS[ i % RUN_COLORS.length ] } ) );

			const seg = [];
			for ( let i = 0; i < R.length - 1; i++ ) { const dx = R[ i + 1 ][ 0 ] - R[ i ][ 0 ], dy = R[ i + 1 ][ 1 ] - R[ i ][ 1 ], L = Math.hypot( dx, dy ); if ( L > 1e-9 ) seg.push( { ax: R[ i ][ 0 ], ay: R[ i ][ 1 ], dx, dy, L } ); }
			const NS = seg.length;
			if ( R.length < 2 || ! NS ) return null;
			const proj = ( s, px, py ) => { let u = ( ( px - s.ax ) * s.dx + ( py - s.ay ) * s.dy ) / ( s.L * s.L ); u = Math.max( 0, Math.min( 1, u ) ); const qx = s.ax + u * s.dx, qy = s.ay + u * s.dy; return { qx, qy, d: Math.hypot( px - qx, py - qy ), cross: ( s.dx * ( py - s.ay ) - s.dy * ( px - s.ax ) ) / s.L }; };
			function Matcher( px, py ) { let b = Infinity; this.i = 0; for ( let j = 0; j < NS; j++ ) { const r = proj( seg[ j ], px, py ); if ( r.d < b ) { b = r.d; this.i = j; } } }
			Matcher.prototype.update = function ( px, py ) { let best = null, bi = this.i, acc = 0; for ( let n = 0; n < NS && acc <= 1.5; n++ ) { const j = ( this.i + n ) % NS, r = proj( seg[ j ], px, py ); if ( ! best || r.d < best.d - 1e-12 ) { best = r; bi = j; } acc += seg[ j ].L; } this.i = bi; best.i = bi; return best; };
			const wrap = a => Math.atan2( Math.sin( a ), Math.cos( a ) ), clip = ( v, m ) => Math.max( -m, Math.min( m, v ) );
			function simulate( b, bhat, k ) {
				const th0 = Math.atan2( seg[ 0 ].dy, seg[ 0 ].dx );
				let x = R[ 0 ][ 0 ] - Math.sin( th0 ) * C.start_lateral, y = R[ 0 ][ 1 ] + Math.cos( th0 ) * C.start_lateral, th = wrap( th0 + C.start_heading );
				const p0x = x + C.ref_off * Math.cos( th ), p0y = y + C.ref_off * Math.sin( th );
				const ctrl = new Matcher( p0x, p0y ), score = new Matcher( p0x, p0y );
				const out = { t: [], e: [], px: [], py: [], nx: [], ny: [], th: [] }; const steps = Math.round( C.duration / DT ), every = 5; let failed = false, failT = null;
				for ( let s = 0; s <= steps; s++ ) {
					const tt = s * DT, v = speedAt( tt ), px = x + C.ref_off * Math.cos( th ), py = y + C.ref_off * Math.sin( th );
					const m = ctrl.update( px, py ), sg = seg[ m.i ];
					const raw = wrap( Math.atan2( sg.dy, sg.dx ) - th ) + Math.atan2( k * ( -m.cross ), Math.abs( v ) + C.v_soft );
					const applied = clip( clip( raw - bhat, C.dmax ) + b, C.dmax );
					if ( s % every === 0 ) { const sc = score.update( px, py ), ss = seg[ sc.i ]; const e = failed ? ( sc.cross >= 0 ? C.corridor : -C.corridor ) : sc.cross; if ( ! failed && Math.abs( e ) > C.corridor ) { failed = true; failT = tt; } out.t.push( tt ); out.e.push( e ); out.px.push( sc.qx ); out.py.push( sc.qy ); out.nx.push( -ss.dy / ss.L ); out.ny.push( ss.dx / ss.L ); out.th.push( th ); }
					const beta = Math.atan( C.lr_frac * Math.tan( applied ) );
					x += v * Math.cos( th + beta ) * DT; y += v * Math.sin( th + beta ) * DT; th = wrap( th + v * Math.cos( beta ) / C.wheelbase * Math.tan( applied ) * DT );
				}
				let mean = 0; out.e.forEach( e => { mean += e; } ); out.mean = mean / out.e.length; out.failed = failed; out.failT = failT; return out;
			}

			// Self-check: replay each recorded run with the inputs it used and compare.
			const checks = runs.map( r => { const p = Object.assign( {}, C, r.set ), sim = simulate( p.b, p.bhat, p.k ); let se = 0, n = 0;
				sim.t.forEach( ( t, j ) => { const v = interp( r.t, r.e, t ); if ( Number.isFinite( v ) ) { se += ( sim.e[ j ] - v ) ** 2; n++; } } ); return { label: r.label, rms: n ? Math.sqrt( se / n ) : null }; } );
			return { C, R, runs, simulate, checks };
		},
		/** Replay check without drawing: ok when every recorded run is matched within TOL_PATH. */
		check( ctx ) {
			const M = this.model( ctx );
			if ( ! M ) return { ok: false, text: 'No route found in the project files.' };
			if ( ! M.runs.length ) return { ok: false, text: 'No recorded run to compare with.' };
			const worst = Math.max( ...M.checks.map( c => c.rms ?? Infinity ) );
			return { ok: worst <= TOL_PATH, text: 'Matches the recorded runs within ' + ( worst * 1000 ).toFixed( 0 ) + ' mm (limit ' + TOL_PATH * 1000 + ' mm).' };
		},
		mount( root, ctx ) {
			try {
			const M = this.model( ctx ), EXAG = 20;
			if ( ! M ) { root.innerHTML = '<p class="ufs-note">This simulation needs the route from the project files.</p>'; return () => {}; }
			const { C, R, runs, simulate, checks } = M;
			const uid = 'uf' + ( ++uidSeq ) + '-';

			root.innerHTML = `
			<div class="ufs">
				<div class="ufs-ctrls">
					<div class="ufs-ctl"><label for="${ uid }pb"><span>Bend the wheels</span><output id="${ uid }pbv"></output></label><input id="${ uid }pb" type="range" min="0" max="0.06" step="0.001"></div>
					<div class="ufs-switch"><label for="${ uid }pfix" style="font-weight:600;cursor:pointer">Software fix</label><button class="ufs-tog" id="${ uid }pfix" type="button" role="switch" aria-label="Software fix"></button></div>
					<div class="ufs-ctl" id="${ uid }pbhW"><label for="${ uid }pbh"><span>Size of the fix</span><output id="${ uid }pbhv"></output></label><input id="${ uid }pbh" type="range" min="0" max="0.06" step="0.0002"></div>
					<div class="ufs-ctl"><label for="${ uid }pk"><span>Steering strength</span><output id="${ uid }pkv"></output></label><input id="${ uid }pk" type="range" min="0.2" max="3" step="0.1"></div>
					<div class="ufs-presets" id="${ uid }pp">
						${ runs.map( ( r, i ) => `<button type="button" data-p="run${ i }" aria-pressed="false">${ esc( r.label ) }</button>` ).join( '' ) }
						<button type="button" data-p="perfect" aria-pressed="false">Perfect fix</button><button type="button" data-p="over" aria-pressed="false">Over-correct</button>
						<button type="button" data-p="stiff" aria-pressed="false">Stiffer steering</button><button type="button" data-p="crash" aria-pressed="false">Bend it a lot</button>
					</div>
				</div>
				<div class="ufs-view">
					<div class="ufs-verdict" id="${ uid }pv" aria-live="polite"><b id="${ uid }pvn"></b><span id="${ uid }pv1"></span></div>
					<div class="ufs-cv"><div class="ufs-cvh"><h4>Route &amp; drift <span class="ufs-note" style="font-weight:400">(×${ EXAG })</span></h4><button type="button" class="ufp-oncar" id="${ uid }pplay" aria-pressed="true">Pause</button></div><canvas class="ufs-plot" id="${ uid }pmap" role="img" aria-label="Top-down map of the route with the simulated car"></canvas></div>
					<div class="ufs-cv"><div class="ufs-cvh"><h4>Off the path</h4><div class="ufs-legend"><span><i style="color:#0B8A7A"></i>You</span>
						${ runs.map( ( r, i ) => `<label><input type="checkbox" data-run="${ i }" checked> <i class="d" style="color:${ r.color }"></i>${ esc( r.label ) }</label>` ).join( '' ) }</div></div>
						<canvas class="ufs-plot" id="${ uid }pchart" role="img" aria-label="Distance from the path over time"></canvas></div>
					<details class="ufs-real"><summary>How real is this?</summary><p id="${ uid }preal"></p></details>
				</div>
			</div>`;
			const $ = id => root.querySelector( '#' + uid + id );
			const realEl = $( 'preal' );

			if ( realEl ) realEl.textContent = 'Built from the project\'s route, controller, gains, start position and measured speed. Position is perfect and steering instant, so the recorded runs are noisier.'
				+ ( checks.length ? ' Replaying the recorded runs: ' + checks.map( c => c.label + ( c.rms === null ? ': no matching points' : ' within ' + ( c.rms * 1000 ).toFixed( 1 ) + ' mm (rms)' ) ).join( ', ' ) + '.' : '' );

			const bb = [ Infinity, Infinity, -Infinity, -Infinity ]; R.forEach( p => { bb[ 0 ] = Math.min( bb[ 0 ], p[ 0 ] ); bb[ 1 ] = Math.min( bb[ 1 ], p[ 1 ] ); bb[ 2 ] = Math.max( bb[ 2 ], p[ 0 ] ); bb[ 3 ] = Math.max( bb[ 3 ], p[ 1 ] ); } );
			const st = { b: C.b, fix: C.bhat > 0, bhat: C.bhat > 0 ? C.bhat : C.b, k: C.k };
			let sim = null, playing = ! prefReduced(), tp = playing ? 0 : C.duration, raf = 0, last = 0, dirty = true, alive = true;
			const deg = r => ( r * 180 / Math.PI ).toFixed( 2 ) + '°';
			function syncPlayBtn() {
				const pb = $( 'pplay' );
				if ( pb ) { pb.textContent = playing ? 'Pause' : 'Play'; pb.setAttribute( 'aria-pressed', playing ? 'true' : 'false' ); }
			}
			function sync() {
				$( 'pb' ).value = st.b; $( 'pbh' ).value = st.bhat; $( 'pk' ).value = st.k; toggle( $( 'pfix' ), st.fix );
				$( 'pbv' ).textContent = deg( st.b ); $( 'pbhv' ).textContent = deg( st.bhat ); $( 'pkv' ).textContent = st.k.toFixed( 1 );
				$( 'pbhW' ).classList.toggle( 'is-off', ! st.fix ); $( 'pbh' ).disabled = ! st.fix; dirty = true;
				if ( ! playing ) { sim = simulate( st.b, st.fix ? st.bhat : 0, st.k ); verdict(); dirty = false; draw(); }
			}
			function preset( n ) {
				const base = { b: C.b || .02, k: C.k, bhat: C.bhat || C.b || .02 };
				if ( n.startsWith( 'run' ) ) { const r = runs[ +n.slice( 3 ) ], p = Object.assign( {}, C, r.set ); Object.assign( st, { b: p.b, k: p.k, fix: p.bhat > 0, bhat: p.bhat > 0 ? p.bhat : st.bhat } ); }
				else Object.assign( st, { perfect: { b: base.b, fix: true, bhat: base.b, k: C.k }, over: { b: base.b, fix: true, bhat: base.b * 2.2, k: C.k }, stiff: { b: base.b, fix: false, k: 3 }, crash: { b: .06, fix: false, k: .2 } }[ n ] );
				tp = playing ? 0 : C.duration;
				root.querySelectorAll( '#' + uid + 'pp button' ).forEach( b => { const on = b.dataset.p === n; b.classList.toggle( 'is-on', on ); b.setAttribute( 'aria-pressed', on ? 'true' : 'false' ); } );
				sync();
			}
			const clr = () => root.querySelectorAll( '#' + uid + 'pp button' ).forEach( b => { b.classList.remove( 'is-on' ); b.setAttribute( 'aria-pressed', 'false' ); } );
			$( 'pb' ).addEventListener( 'input', e => { st.b = +e.target.value; clr(); sync(); } );
			$( 'pbh' ).addEventListener( 'input', e => { st.bhat = +e.target.value; clr(); sync(); } );
			$( 'pk' ).addEventListener( 'input', e => { st.k = +e.target.value; clr(); sync(); } );
			$( 'pfix' ).addEventListener( 'click', () => { st.fix = ! st.fix; clr(); tp = playing ? 0 : C.duration; sync(); } );
			$( 'pplay' ).addEventListener( 'click', () => {
				playing = ! playing;
				if ( playing && tp >= C.duration - .05 ) tp = 0;
				last = 0;
				syncPlayBtn();
				draw();
			} );
			root.querySelectorAll( '#' + uid + 'pp button' ).forEach( b => b.addEventListener( 'click', () => preset( b.dataset.p ) ) );
			root.querySelectorAll( '[data-run]' ).forEach( c => c.addEventListener( 'change', draw ) );

			function verdict() {
				const mm = Math.abs( sim.mean * 1000 ), side = sim.mean >= 0 ? 'left' : 'right', el = $( 'pv' );
				el.classList.remove( 'is-bad', 'is-good' );
				if ( sim.failed ) { el.classList.add( 'is-bad' ); $( 'pvn' ).innerHTML = 'Off<small>road</small>'; $( 'pv1' ).textContent = 'Left the lane at ' + sim.failT.toFixed( 1 ) + ' s.'; return; }
				$( 'pvn' ).innerHTML = mm.toFixed( 1 ) + '<small>mm ' + side + '</small>';
				const resid = st.b - ( st.fix ? st.bhat : 0 );
				if ( Math.abs( resid ) < .0015 ) { el.classList.add( 'is-good' ); $( 'pv1' ).textContent = 'Fixed.'; }
				else $( 'pv1' ).textContent = resid > 0 ? 'Leans left to fight the bent wheels.' : 'Too much fix: now it leans right.';
			}
			function drawMap() {
				const c = $( 'pmap' ), w = c.clientWidth;
				if ( w < 20 ) return;
				const h = Math.max( 220, Math.min( 380, Math.round( w * .52 ) ) );
				const { g } = canvas( c, h ), pad = 18, spanX = Math.max( 1e-6, bb[ 2 ] - bb[ 0 ] ), spanY = Math.max( 1e-6, bb[ 3 ] - bb[ 1 ] );
				const sc = Math.min( ( w - 2 * pad ) / spanX, ( h - 2 * pad ) / spanY );
				const ox = ( w - sc * spanX ) / 2, oy = ( h - sc * spanY ) / 2, X = x => ox + ( x - bb[ 0 ] ) * sc, Y = y => h - ( oy + ( y - bb[ 1 ] ) * sc );
				const line = () => { g.beginPath(); R.forEach( ( p, i ) => i ? g.lineTo( X( p[ 0 ] ), Y( p[ 1 ] ) ) : g.moveTo( X( p[ 0 ] ), Y( p[ 1 ] ) ) ); };
				g.clearRect( 0, 0, w, h ); g.lineJoin = 'round'; g.lineCap = 'round';
				const road = Math.min( 2 * C.corridor * EXAG * sc, 28 );
				g.strokeStyle = '#D3DAE1'; g.lineWidth = road + 2; line(); g.stroke();
				g.strokeStyle = '#EDF1F4'; g.lineWidth = road; line(); g.stroke();
				g.strokeStyle = '#9AA7B4'; g.lineWidth = 1; g.setLineDash( [ 4, 5 ] ); line(); g.stroke(); g.setLineDash( [] );
				if ( ! sim || ! sim.t.length ) return;
				const up = Math.min( sim.t.length - 1, Math.round( tp / .05 ) ), pt = j => [ sim.px[ j ] + sim.nx[ j ] * sim.e[ j ] * EXAG, sim.py[ j ] + sim.ny[ j ] * sim.e[ j ] * EXAG ];
				g.strokeStyle = 'rgba(11,138,122,.22)'; g.lineWidth = 2; g.beginPath(); for ( let j = 0; j < sim.t.length; j++ ) { const q = pt( j ); j ? g.lineTo( X( q[ 0 ] ), Y( q[ 1 ] ) ) : g.moveTo( X( q[ 0 ] ), Y( q[ 1 ] ) ); } g.stroke();
				g.strokeStyle = sim.failed && tp >= sim.failT ? '#B42318' : '#0B8A7A'; g.lineWidth = 3; g.beginPath(); for ( let j = 0; j <= up; j++ ) { const q = pt( j ); j ? g.lineTo( X( q[ 0 ] ), Y( q[ 1 ] ) ) : g.moveTo( X( q[ 0 ] ), Y( q[ 1 ] ) ); } g.stroke();
				const q = pt( up ); g.save(); g.translate( X( q[ 0 ] ), Y( q[ 1 ] ) ); g.rotate( -sim.th[ up ] );
				g.fillStyle = '#0F1720'; g.beginPath(); g.roundRect ? g.roundRect( -8, -5, 17, 10, 3 ) : g.rect( -8, -5, 17, 10 ); g.fill(); g.fillStyle = '#12B39C'; g.fillRect( 5, -4, 3, 8 ); g.restore();
			}
			function drawChart() {
				const c = $( 'pchart' ), w = c.clientWidth;
				if ( w < 80 ) return;
				const h = Math.max( 190, Math.min( 250, Math.round( w * .3 ) ) );
				const { g } = canvas( c, h ), L = 50, Rr = 10, T = 12, B = 24, W = Math.max( 1, w - L - Rr ), H = Math.max( 1, h - T - B );
				const ser = [];
				root.querySelectorAll( '[data-run]' ).forEach( cb => { if ( cb.checked ) { const r = runs[ +cb.dataset.run ]; ser.push( { t: r.t, e: r.e, c: r.color, d: [ 5, 4 ], w: 1.4 } ); } } );
				if ( sim ) ser.push( { t: sim.t, e: sim.e, c: '#0B8A7A', d: [], w: 2.6 } );
				let lo = -.06, hi = .06; ser.forEach( s => s.e.forEach( v => { if ( v !== null ) { lo = Math.min( lo, v ); hi = Math.max( hi, v ); } } ) );
				lo = Math.max( lo, -C.corridor * 1.05 ); hi = Math.min( hi, C.corridor * 1.05 );
				const span = Math.max( 1e-6, hi - lo ), dur = Math.max( .1, C.duration );
				const X = x => L + x / dur * W, Y = v => T + ( hi - v ) / span * H;
				g.clearRect( 0, 0, w, h ); g.font = '11px Onest, sans-serif'; g.fillStyle = '#566270';
				const step = ( hi - lo ) > .18 ? .05 : .02;
				for ( let v = Math.ceil( lo / step ) * step; v <= hi + 1e-9; v += step ) { const yy = Math.round( Y( v ) ) + .5; g.strokeStyle = Math.abs( v ) < 1e-9 ? '#9AA7B4' : '#E6EBEF'; g.lineWidth = 1; g.beginPath(); g.moveTo( L, yy ); g.lineTo( L + W, yy ); g.stroke(); g.textAlign = 'right'; g.textBaseline = 'middle'; g.fillText( Math.round( v * 1000 ) + ' mm', L - 6, yy ); }
				for ( let x = 0; x <= C.duration; x += 5 ) { g.textAlign = 'center'; g.textBaseline = 'top'; g.fillText( x + ' s', X( x ), T + H + 6 ); }
				g.textAlign = 'left'; g.textBaseline = 'top'; g.fillText( 'left ↑', L + 6, T + 2 ); g.textBaseline = 'bottom'; g.fillText( 'right ↓', L + 6, T + H - 2 );
				g.save(); g.beginPath(); g.rect( L, T, W, H ); g.clip();
				ser.forEach( s => { g.strokeStyle = s.c; g.lineWidth = s.w; g.setLineDash( s.d ); g.beginPath(); let on = false; for ( let j = 0; j < s.t.length; j++ ) { if ( s.e[ j ] === null || s.t[ j ] > C.duration ) { on = false; continue; } const px = X( s.t[ j ] ), py = Y( s.e[ j ] ); on ? g.lineTo( px, py ) : g.moveTo( px, py ); on = true; } g.stroke(); } );
				g.setLineDash( [] ); g.strokeStyle = '#0F1720'; g.lineWidth = 1; g.beginPath(); g.moveTo( X( tp ) + .5, T ); g.lineTo( X( tp ) + .5, T + H ); g.stroke(); g.restore();
			}
			function draw() { drawMap(); drawChart(); }
			function frame( ts ) {
				if ( ! alive ) return;
				if ( dirty ) { sim = simulate( st.b, st.fix ? st.bhat : 0, st.k ); verdict(); dirty = false; }
				const dt = last ? Math.min( .05, ( ts - last ) / 1000 ) : 0; last = ts;
				if ( playing ) { tp += dt * 3; if ( tp > C.duration ) tp = 0; }
				draw(); raf = requestAnimationFrame( frame );
			}
			syncPlayBtn();
			if ( runs.length ) preset( 'run0' ); else sync();
			raf = requestAnimationFrame( frame );
			const ro = new ResizeObserver( () => draw() ); ro.observe( root );
			return () => { alive = false; cancelAnimationFrame( raf ); ro.disconnect(); };
			} catch {
				root.innerHTML = '<p class="ufs-note">Could not render simulation.</p>';
				return () => {};
			}
		},
	};

	/* ==================================================================
	   speed_loop: PI speed control with anti-windup on a first-order motor,
	   the motor fitted to the project's recorded speed.
	   ================================================================== */
	const speedCache = new WeakMap();
	const speedLoop = {
		label: 'Speed control',
		defaults: { v_ref: .6, kp: .1, ki: 1, umax: .3 },
		model( ctx ) {
			const P = Object.assign( {}, this.defaults, ctx.inputs ), VREF = P.v_ref, TEND = 12, DT = .01;
			const key = JSON.stringify( [ P.v_ref, P.kp, P.ki, P.umax ] );
			const cacheObj = ctx && Array.isArray( ctx.streams ) ? ctx.streams : null;
			let bucket = cacheObj ? speedCache.get( cacheObj ) : null;
			if ( bucket && bucket.has( key ) ) return bucket.get( key );
			const runs = ( ctx.streams || [] ).filter( s => s.role === 'run' && ! s.error ).map( s => {
				const pair = cols( s );
				if ( pair.length < 2 ) return { label: s.label || 'Recorded', pts: [] };
				const [ T, V ] = pair;
				return { label: s.label || 'Recorded', pts: T.map( ( t, i ) => [ t, V[ i ] ] ).filter( p => p[ 0 ] !== null && p[ 0 ] >= 0 && p[ 0 ] <= TEND && p[ 1 ] !== null ) };
			} );
			const meas = runs.length ? runs[ 0 ].pts : [];
			function run( kp, ki, umax, aw, hill, K, tau ) {
				let v = 0, I = 0; const out = []; let peak = 0, settle = null, post = 0, hillSat = false;
				const dh = -.4 * VREF / ( K || 1 ), tauSafe = Math.max( 1e-4, tau );
				for ( let s = 0; s <= TEND / DT; s++ ) {
					const tt = s * DT, e = VREF - v; let u = kp * e + ki * I; const sat = Math.abs( u ) > umax; u = Math.max( -umax, Math.min( umax, u ) );
					if ( ! aw || ! sat || Math.sign( e ) !== Math.sign( u ) ) I += e * DT;
					const onHill = hill && tt >= 6 && tt < 8; if ( onHill && sat ) hillSat = true;
					v += ( K * ( u + ( onHill ? dh : 0 ) ) - v ) / tauSafe * DT;
					if ( s % 5 === 0 ) out.push( [ tt, v, u ] );
					if ( tt < 6 ) peak = Math.max( peak, v ); else if ( tt >= 8 ) post = Math.max( post, v );
				}
				const from = hill ? 8 : 0;
				for ( let j = out.length - 1; j >= 0; j-- ) { if ( Math.abs( out[ j ][ 1 ] - VREF ) > .01 ) { settle = j === out.length - 1 ? null : out[ j + 1 ][ 0 ] - from; break; } if ( j === 0 ) settle = 0; }
				return { out, peak, settle, post, hillSat };
			}
			let best = { err: Infinity, K: 3, tau: .3 };
			if ( meas.length ) {
				const evalGrid = ( kLo, kHi, kStep, tLo, tHi, tStep ) => {
					for ( let K = kLo; K <= kHi + 1e-9; K += kStep ) for ( let tau = tLo; tau <= tHi + 1e-9; tau += tStep ) {
						const r = run( P.kp, P.ki, P.umax, true, false, K, tau ); let err = 0;
						for ( const [ mt, mv ] of meas ) { const j = Math.max( 0, Math.min( r.out.length - 1, Math.round( mt / .05 ) ) ); err += ( r.out[ j ][ 1 ] - mv ) ** 2; }
						err = Math.sqrt( err / meas.length ); if ( err < best.err ) best = { err, K, tau };
					}
				};
				evalGrid( 1, 20, 1.0, .05, 1.5, .1 );
				evalGrid( Math.max( 1, best.K - 1.0 ), Math.min( 20, best.K + 1.0 ), .2, Math.max( .05, best.tau - .1 ), Math.min( 1.5, best.tau + .1 ), .025 );
			}
			const result = { P, VREF, TEND, runs, meas, run, best };
			if ( cacheObj ) {
				if ( ! bucket ) { bucket = new Map(); speedCache.set( cacheObj, bucket ); }
				bucket.set( key, result );
			}
			return result;
		},
		/** Fit check without drawing: ok when the fitted motor follows the recorded speed within TOL_SPEED. */
		check( ctx ) {
			const M = this.model( ctx );
			if ( ! M.meas.length ) return { ok: false, text: 'No recorded speed to compare with.' };
			return { ok: M.best.err <= TOL_SPEED, text: 'Matches the recorded speed within ' + ( M.best.err * 1000 ).toFixed( 0 ) + ' mm/s (limit ' + TOL_SPEED * 1000 + ' mm/s).' };
		},
		mount( root, ctx ) {
			try {
			const { P, VREF, TEND, runs, meas, run, best } = this.model( ctx );
			const uid = 'uf' + ( ++uidSeq ) + '-';
			root.innerHTML = `
			<div class="ufs">
				<div class="ufs-ctrls">
					<div class="ufs-ctl"><label for="${ uid }skp"><span>Push</span><output id="${ uid }skpv"></output></label><input id="${ uid }skp" type="range" min="0" max="1" step="0.01"></div>
					<div class="ufs-ctl"><label for="${ uid }ski"><span>Memory</span><output id="${ uid }skiv"></output></label><input id="${ uid }ski" type="range" min="0" max="8" step="0.1"></div>
					<div class="ufs-ctl"><label for="${ uid }su"><span>Motor strength</span><output id="${ uid }suv"></output></label><input id="${ uid }su" type="range" min="0.05" max="0.5" step="0.01"></div>
					<div class="ufs-switch"><label for="${ uid }saw" style="font-weight:600;cursor:pointer">Anti-windup</label><button class="ufs-tog" id="${ uid }saw" type="button" role="switch" aria-label="Anti-windup"></button></div>
					<div class="ufs-switch"><label for="${ uid }shill" style="font-weight:600;cursor:pointer">Hill</label><button class="ufs-tog" id="${ uid }shill" type="button" role="switch" aria-label="Hill"></button></div>
					<div class="ufs-presets" id="${ uid }sp"><button type="button" data-p="orig" aria-pressed="false">Original tuning</button><button type="button" data-p="wild" aria-pressed="false">Too much memory</button><button type="button" data-p="sleepy" aria-pressed="false">Sleepy</button><button type="button" data-p="windup" aria-pressed="false">Wind-up</button></div>
				</div>
				<div class="ufs-view">
					<div class="ufs-verdict" id="${ uid }sv" aria-live="polite"><b id="${ uid }svn"></b><span id="${ uid }sv1"></span></div>
					<div class="ufs-cv"><div class="ufs-cvh"><h4>Speed</h4><div class="ufs-legend"><span><i style="color:#0B8A7A"></i>You</span>${ meas.length ? `<label><input type="checkbox" id="${ uid }sm" checked> <i class="d" style="color:#D9480F"></i>${ esc( runs[ 0 ].label ) }</label>` : '' }<span><i class="d" style="color:#9AA7B4"></i>${ VREF } m/s</span></div></div><canvas class="ufs-plot" id="${ uid }sch" role="img" aria-label="Speed over time"></canvas></div>
					<div class="ufs-cv"><div class="ufs-cvh"><h4>Throttle (cmd)</h4><div class="ufs-legend"><span><i style="color:#0F1720"></i>Command</span><span><i class="d" style="color:#D9480F"></i>Limit</span></div></div><canvas class="ufs-plot" id="${ uid }sth" role="img" aria-label="Throttle over time"></canvas></div>
					<details class="ufs-real"><summary>How real is this?</summary><p>${ meas.length ? 'The project\'s controller and gains. The motor\'s response is fitted to the recorded speed (within ' + ( best.err * 1000 ).toFixed( 0 ) + ' mm/s).' : 'The project\'s controller and gains on a typical motor response. No recorded speed was found to fit it to.' }</p></details>
				</div>
			</div>`;
			const $ = id => root.querySelector( '#' + uid + id );
			const ORIG = { kp: P.kp, ki: P.ki, umax: P.umax, aw: true, hill: false }, st = Object.assign( {}, ORIG );
			let r = null, alive = true;
			function sync() { $( 'skp' ).value = st.kp; $( 'ski' ).value = st.ki; $( 'su' ).value = st.umax; toggle( $( 'saw' ), st.aw ); toggle( $( 'shill' ), st.hill );
				$( 'skpv' ).textContent = st.kp.toFixed( 2 ); $( 'skiv' ).textContent = st.ki.toFixed( 1 ); $( 'suv' ).textContent = st.umax.toFixed( 2 ); compute(); }
			function preset( n ) { const m = { orig: ORIG, wild: { kp: P.kp, ki: P.ki * 7, umax: P.umax, aw: true, hill: false }, sleepy: { kp: P.kp * .1, ki: P.ki * .08, umax: P.umax, aw: true, hill: false }, windup: { kp: P.kp, ki: P.ki * 2.5, umax: Math.ceil( VREF / best.K * 1.25 * 100 ) / 100, aw: false, hill: true } };
				Object.assign( st, m[ n ] ); root.querySelectorAll( '#' + uid + 'sp button' ).forEach( b => { const on = b.dataset.p === n; b.classList.toggle( 'is-on', on ); b.setAttribute( 'aria-pressed', on ? 'true' : 'false' ); } ); sync(); }
			const clr = () => root.querySelectorAll( '#' + uid + 'sp button' ).forEach( b => { b.classList.remove( 'is-on' ); b.setAttribute( 'aria-pressed', 'false' ); } );
			[ 'skp', 'ski', 'su' ].forEach( id => $( id ).addEventListener( 'input', e => { st[ { skp: 'kp', ski: 'ki', su: 'umax' }[ id ] ] = +e.target.value; clr(); sync(); } ) );
			$( 'saw' ).addEventListener( 'click', () => { st.aw = ! st.aw; clr(); sync(); } ); $( 'shill' ).addEventListener( 'click', () => { st.hill = ! st.hill; clr(); sync(); } );
			root.querySelectorAll( '#' + uid + 'sp button' ).forEach( b => b.addEventListener( 'click', () => preset( b.dataset.p ) ) );
			if ( $( 'sm' ) ) $( 'sm' ).addEventListener( 'change', draw );
			function compute() {
				r = run( st.kp, st.ki, st.umax, st.aw, st.hill, best.K, best.tau );
				const denom = Math.abs( VREF ) > 1e-6 ? VREF : 1;
				const over = Math.max( 0, ( r.peak - VREF ) / denom * 100 ), el = $( 'sv' ), top = Math.max( ...r.out.map( p => p[ 1 ] ) ); el.classList.remove( 'is-bad', 'is-good' );
				if ( top < VREF * .97 ) { el.classList.add( 'is-bad' ); $( 'svn' ).innerHTML = top.toFixed( 2 ) + '<small>m/s top</small>'; $( 'sv1' ).textContent = st.umax * best.K < VREF * 1.05 ? 'Motor too weak.' : 'Too slow to get there.'; }
				else if ( over > 15 ) { el.classList.add( 'is-bad' ); $( 'svn' ).innerHTML = over.toFixed( 0 ) + '<small>% overshoot</small>'; $( 'sv1' ).textContent = st.aw ? 'Too much memory.' : 'Wind-up.'; }
				else if ( st.hill && ( r.post - VREF ) / denom > .12 ) { el.classList.add( 'is-bad' ); $( 'svn' ).innerHTML = ( ( r.post - VREF ) / denom * 100 ).toFixed( 0 ) + '<small>% surge</small>'; $( 'sv1' ).textContent = r.hillSat && ! st.aw ? 'Wind-up after the hill.' : 'Surges after the hill.'; }
				else { if ( r.settle !== null && r.settle < 4 ) el.classList.add( 'is-good' ); $( 'svn' ).innerHTML = ( r.settle === null ? '–' : r.settle.toFixed( 1 ) ) + '<small>s to settle</small>'; $( 'sv1' ).textContent = r.settle === null ? 'Never settles.' : ( st.hill ? 'Rides over the hill.' : 'Steady at ' + VREF + ' m/s.' ); }
				draw();
			}
			function plot( c, h, series, lo, hi, refY ) {
				if ( ( c.clientWidth || 0 ) < 80 ) return;
				const { g, w } = canvas( c, h ), L = 50, Rr = 10, T = 10, B = 22, W = Math.max( 1, w - L - Rr ), H = Math.max( 1, h - T - B ), span = Math.max( 1e-6, hi - lo ), X = x => L + x / TEND * W, Y = v => T + ( hi - v ) / span * H;
				g.clearRect( 0, 0, w, h ); g.font = '11px Onest, sans-serif'; g.fillStyle = '#566270';
				for ( let k = 0; k <= 4; k++ ) { const v = lo + k * ( hi - lo ) / 4, yy = Math.round( Y( v ) ) + .5; g.strokeStyle = '#E6EBEF'; g.beginPath(); g.moveTo( L, yy ); g.lineTo( L + W, yy ); g.stroke(); g.textAlign = 'right'; g.textBaseline = 'middle'; g.fillText( v.toFixed( 2 ), L - 6, yy ); }
				for ( let x = 0; x <= TEND; x += 2 ) { g.textAlign = 'center'; g.textBaseline = 'top'; g.fillText( x + ' s', X( x ), T + H + 5 ); }
				const refs = Array.isArray( refY ) ? refY : ( refY !== undefined ? [ { y: refY, color: '#9AA7B4' } ] : [] );
				refs.forEach( rf => { g.strokeStyle = rf.color || '#9AA7B4'; g.setLineDash( [ 4, 4 ] ); g.beginPath(); g.moveTo( L, Y( rf.y ) ); g.lineTo( L + W, Y( rf.y ) ); g.stroke(); g.setLineDash( [] ); } );
				if ( st.hill ) { g.fillStyle = 'rgba(180,35,24,.07)'; g.fillRect( X( 6 ), T, X( 8 ) - X( 6 ), H ); g.fillStyle = '#B42318'; g.textAlign = 'left'; g.textBaseline = 'top'; g.fillText( 'hill', X( 6 ) + 4, T + 2 ); }
				g.save(); g.beginPath(); g.rect( L, T, W, H ); g.clip();
				series.forEach( s => { g.strokeStyle = s.c; g.lineWidth = s.w; g.setLineDash( s.d || [] ); g.beginPath(); s.p.forEach( ( p, i ) => i ? g.lineTo( X( p[ 0 ] ), Y( p[ 1 ] ) ) : g.moveTo( X( p[ 0 ] ), Y( p[ 1 ] ) ) ); g.stroke(); } );
				g.restore();
			}
			function draw() {
				if ( ! alive || ! r ) return;
				const w = $( 'sch' ).clientWidth, hi = Math.max( VREF * 1.35, ...r.out.map( p => p[ 1 ] ) ) * 1.05;
				const ser = []; if ( $( 'sm' ) && $( 'sm' ).checked ) ser.push( { p: meas, c: '#D9480F', w: 1.4, d: [ 5, 4 ] } ); ser.push( { p: r.out.map( p => [ p[ 0 ], p[ 1 ] ] ), c: '#0B8A7A', w: 2.6 } );
				plot( $( 'sch' ), Math.max( 190, Math.min( 250, Math.round( w * .3 ) ) ), ser, 0, Math.ceil( hi * 10 ) / 10, VREF );
				const uLim = Math.max( .5, st.umax * 1.25 );
				plot( $( 'sth' ), 120, [ { p: r.out.map( p => [ p[ 0 ], p[ 2 ] ] ), c: '#0F1720', w: 1.8 } ], Math.min( -.1, -st.umax * 1.25 ), uLim, [ { y: st.umax, color: '#D9480F' }, { y: -st.umax, color: '#D9480F' } ] );
			}
			preset( 'orig' );
			const ro = new ResizeObserver( () => draw() ); ro.observe( root );
			return () => { alive = false; ro.disconnect(); };
			} catch {
				root.innerHTML = '<p class="ufs-note">Could not render simulation.</p>';
				return () => {};
			}
		},
	};

	/* ==================================================================
	   lidar_aeb: 2D RPLiDAR obstacle detection and emergency braking on QCar 2.
	   ================================================================== */
	const lidarAeb = {
		label: 'LiDAR braking',
		defaults: { v_init: .6, d_obs: 1.5, d_stop: .45, a_brake: 1.2, latency: .08, noise: .02, duration: 5 },
		model( ctx ) {
			const C = Object.assign( {}, this.defaults, ctx && ctx.inputs ), DT = .02;
			const runs = getRunStreams( ctx, C.duration );
			function simulate( vInit, dStop, latency, noise, aBrake ) {
				let d = Math.max( .2, C.d_obs ), v = Math.max( .05, vInit ), t = 0;
				const steps = Math.round( C.duration / DT ), queue = [];
				let brakeCmdT = null, stopT = null, crashed = false, crashT = null, minClear = d, falseStop = false;
				const tArr = [], dArr = [], measArr = [], vArr = [];
				for ( let s = 0; s <= steps; s++ ) {
					t = s * DT;
					const dMeas = Math.max( 0, d + detNoise( s + 1, noise ) );
					const triggerDist = dStop + ( v * v ) / ( 2 * Math.max( .2, aBrake ) );
					queue.push( { t, hit: dMeas <= triggerDist && v > .01 } );
					while ( queue.length > 1 && t - queue[ 0 ].t >= latency ) queue.shift();
					const delayedHit = ( t >= latency ) ? queue[ 0 ].hit : false;
					if ( delayedHit && brakeCmdT === null ) {
						brakeCmdT = t;
						if ( d > triggerDist + .15 ) falseStop = true;
					}
					const braking = brakeCmdT !== null && t >= brakeCmdT;
					if ( braking && v > 0 ) v = Math.max( 0, v - aBrake * DT );
					d = Math.max( 0, d - v * DT );
					if ( d <= .01 && v > .04 && ! crashed ) { crashed = true; crashT = t; v = 0; }
					if ( v <= .005 && stopT === null && brakeCmdT !== null && ! crashed ) stopT = t;
					minClear = Math.min( minClear, d );
					if ( s % 2 === 0 ) { tArr.push( t ); dArr.push( d ); measArr.push( dMeas ); vArr.push( v ); }
				}
				return { t: tArr, d: dArr, meas: measArr, v: vArr, brakeCmdT, stopT, crashed, crashT, minClear, falseStop };
			}
			return { C, runs, simulate };
		},
		check( ctx ) {
			const M = this.model( ctx ), C = M.C;
			const base = M.simulate( C.v_init, C.d_stop, C.latency, C.noise, C.a_brake );
			return checkAgainstRun( base.t, base.d, M.runs, .15, 'mm', 1000, 'QCar 2 LiDAR AEB model' );
		},
		mount( root, ctx ) {
			try {
				const M = this.model( ctx ), { C, runs, simulate } = M;
				const uid = 'uf' + ( ++uidSeq ) + '-';
				root.innerHTML = `
				<div class="ufs">
					<div class="ufs-ctrls">
						<div class="ufs-ctl"><label for="${ uid }lv"><span>Approach speed</span><output id="${ uid }lvv"></output></label><input id="${ uid }lv" type="range" min="0.2" max="1.4" step="0.05"></div>
						<div class="ufs-ctl"><label for="${ uid }lds"><span>Safe stop margin</span><output id="${ uid }ldsv"></output></label><input id="${ uid }lds" type="range" min="0.15" max="0.9" step="0.05"></div>
						<div class="ufs-ctl"><label for="${ uid }llat"><span>Scan + compute delay</span><output id="${ uid }llatv"></output></label><input id="${ uid }llat" type="range" min="0" max="0.5" step="0.02"></div>
						<div class="ufs-ctl"><label for="${ uid }lno"><span>LiDAR jitter</span><output id="${ uid }lnov"></output></label><input id="${ uid }lno" type="range" min="0" max="0.25" step="0.01"></div>
						<div class="ufs-ctl"><label for="${ uid }lab"><span>Brake decel</span><output id="${ uid }labv"></output></label><input id="${ uid }lab" type="range" min="0.4" max="2.5" step="0.1"></div>
						<div class="ufs-presets" id="${ uid }lp">
							<button type="button" data-p="orig" aria-pressed="false">Project baseline</button><button type="button" data-p="fast" aria-pressed="false">Too fast</button>
							<button type="button" data-p="lag" aria-pressed="false">High latency</button><button type="button" data-p="noisy" aria-pressed="false">Noisy scan</button>
						</div>
					</div>
					<div class="ufs-view">
						<div class="ufs-verdict" id="${ uid }lvbox" aria-live="polite"><b id="${ uid }lvn"></b><span id="${ uid }lv1"></span></div>
						<div class="ufs-cv"><canvas class="ufs-plot" id="${ uid }lstrip" role="img" aria-label="QCar 2 top-down braking distance to obstacle"></canvas></div>
						<div class="ufs-cv"><div class="ufs-cvh"><h4>Obstacle clearance</h4><div class="ufs-legend"><span><i style="color:#0B8A7A"></i>True gap</span><span><i class="d" style="color:#7C3AED"></i>LiDAR reading</span>
							${ runs.map( ( r, i ) => `<label><input type="checkbox" data-run="${ i }" checked> <i class="d" style="color:${ r.color }"></i>${ esc( r.label ) }</label>` ).join( '' ) }</div></div>
							<canvas class="ufs-plot" id="${ uid }lchart" role="img" aria-label="Clearance distance over time"></canvas></div>
						<details class="ufs-real"><summary>How real is this?</summary><p>Models QCar 2 RPLiDAR range reading with latency and longitudinal braking kinematics against a stationary obstacle at ${ C.d_obs.toFixed( 2 ) } m.</p></details>
					</div>
				</div>`;
				const $ = id => root.querySelector( '#' + uid + id );
				const ORIG = { v: C.v_init, dStop: C.d_stop, latency: C.latency, noise: C.noise, aBrake: C.a_brake }, st = Object.assign( {}, ORIG );
				let sim = null, alive = true;
				function compute() {
					sim = simulate( st.v, st.dStop, st.latency, st.noise, st.aBrake );
					const el = $( 'lvbox' ); el.classList.remove( 'is-bad', 'is-good' );
					if ( sim.crashed ) { el.classList.add( 'is-bad' ); $( 'lvn' ).innerHTML = 'Hit<small>@ ' + sim.crashT.toFixed( 2 ) + ' s</small>'; $( 'lv1' ).textContent = 'Braking started too late for the current speed & delay.'; }
					else if ( sim.minClear < Math.max( .12, st.dStop * .55 ) ) { el.classList.add( 'is-bad' ); $( 'lvn' ).innerHTML = ( sim.minClear * 100 ).toFixed( 0 ) + '<small>cm gap</small>'; $( 'lv1' ).textContent = 'Near miss — margin violated.'; }
					else { el.classList.add( 'is-good' ); $( 'lvn' ).innerHTML = ( sim.minClear * 100 ).toFixed( 0 ) + '<small>cm clear</small>'; $( 'lv1' ).textContent = sim.falseStop ? 'Stopped early from noisy LiDAR spike.' : ( 'Stopped cleanly at ' + ( sim.stopT ? sim.stopT.toFixed( 2 ) : '–' ) + ' s.' ); }
					draw();
				}
				function sync() {
					$( 'lv' ).value = st.v; $( 'lds' ).value = st.dStop; $( 'llat' ).value = st.latency; $( 'lno' ).value = st.noise; $( 'lab' ).value = st.aBrake;
					$( 'lvv' ).textContent = st.v.toFixed( 2 ) + ' m/s'; $( 'ldsv' ).textContent = st.dStop.toFixed( 2 ) + ' m';
					$( 'llatv' ).textContent = Math.round( st.latency * 1000 ) + ' ms'; $( 'lnov' ).textContent = Math.round( st.noise * 100 ) + ' cm';
					$( 'labv' ).textContent = st.aBrake.toFixed( 1 ) + ' m/s²';
					compute();
				}
				function preset( n ) {
					const m = { orig: ORIG, fast: { v: 1.25, dStop: C.d_stop, latency: C.latency, noise: C.noise, aBrake: 1.0 }, lag: { v: C.v_init, dStop: C.d_stop, latency: .42, noise: .03, aBrake: C.a_brake }, noisy: { v: C.v_init, dStop: C.d_stop, latency: C.latency, noise: .22, aBrake: C.a_brake } };
					Object.assign( st, m[ n ] ); root.querySelectorAll( '#' + uid + 'lp button' ).forEach( b => { const on = b.dataset.p === n; b.classList.toggle( 'is-on', on ); b.setAttribute( 'aria-pressed', on ? 'true' : 'false' ); } ); sync();
				}
				const clr = () => root.querySelectorAll( '#' + uid + 'lp button' ).forEach( b => { b.classList.remove( 'is-on' ); b.setAttribute( 'aria-pressed', 'false' ); } );
				[ [ 'lv', 'v' ], [ 'lds', 'dStop' ], [ 'llat', 'latency' ], [ 'lno', 'noise' ], [ 'lab', 'aBrake' ] ].forEach( ( [ id, k ] ) => $( id ).addEventListener( 'input', e => { st[ k ] = +e.target.value; clr(); sync(); } ) );
				root.querySelectorAll( '#' + uid + 'lp button' ).forEach( b => b.addEventListener( 'click', () => preset( b.dataset.p ) ) );
				root.querySelectorAll( '[data-run]' ).forEach( cb => cb.addEventListener( 'change', draw ) );
				function draw() {
					if ( ! alive || ! sim ) return;
					const sc = $( 'lstrip' ), sw = sc.clientWidth || 0;
					if ( sw > 60 ) {
						const { g, w } = canvas( sc, 96 ), L = 24, Rr = 28, span = Math.max( .5, C.d_obs + .3 ), X = d => L + ( span - d ) / span * ( w - L - Rr );
						g.clearRect( 0, 0, w, 96 );
						g.fillStyle = '#EDF1F4'; g.fillRect( L, 24, w - L - Rr, 42 );
						g.strokeStyle = '#9AA7B4'; g.setLineDash( [ 4, 4 ] ); g.beginPath(); g.moveTo( X( st.dStop ), 18 ); g.lineTo( X( st.dStop ), 74 ); g.stroke(); g.setLineDash( [] );
						g.fillStyle = '#566270'; g.font = '11px Onest, sans-serif'; g.textAlign = 'center';
						const stopLblX = Math.max( L + 26, Math.min( w - Rr - 26, X( st.dStop ) ) );
						g.fillText( 'Stop line', stopLblX, 14 );
						const obsX = X( 0 ); g.fillStyle = '#B42318'; g.fillRect( obsX - 6, 26, 12, 38 );
						g.textAlign = 'right'; g.fillText( 'Obstacle', w - 8, 82 );
						const carFront = sim.d[ sim.d.length - 1 ], cx = X( carFront );
						g.fillStyle = sim.crashed ? '#B42318' : '#0F1720'; g.fillRect( cx - 34, 33, 34, 24 );
						g.fillStyle = '#12B39C'; g.fillRect( cx - 7, 36, 5, 18 );
						g.fillStyle = '#0B8A7A'; g.textAlign = 'left'; g.fillText( 'Final gap: ' + ( carFront * 100 ).toFixed( 0 ) + ' cm', L, 82 );
					}
					const ser = [ { p: sim.t.map( ( t, i ) => [ t, sim.meas[ i ] ] ), c: '#7C3AED', w: 1.3, d: [ 3, 3 ] }, { p: sim.t.map( ( t, i ) => [ t, sim.d[ i ] ] ), c: '#0B8A7A', w: 2.5 } ];
					root.querySelectorAll( '[data-run]' ).forEach( cb => { if ( cb.checked ) { const r = runs[ +cb.dataset.run ]; ser.push( { p: r.pts, c: r.color, w: 1.5, d: [ 5, 4 ] } ); } } );
					drawSeriesPlot( $( 'lchart' ), 205, C.duration, 1, ser, 0, Math.max( C.d_obs * 1.15, 1 ), v => v.toFixed( 2 ) + ' m', [ { y: st.dStop, color: '#D9480F' } ] );
				}
				preset( 'orig' );
				const ro = new ResizeObserver( () => draw() ); ro.observe( root );
				return () => { alive = false; ro.disconnect(); };
			} catch {
				root.innerHTML = '<p class="ufs-note">Could not render simulation.</p>';
				return () => {};
			}
		},
	};

	/* ==================================================================
	   vision_gate: Camera confidence + temporal voting for signs/lights/YOLO.
	   ================================================================== */
	const visionGate = {
		label: 'Camera perception',
		defaults: { conf_thresh: .65, confirm_frames: 3, fps: 15, blur: .15, true_conf: .85, false_rate: .08, v_car: .5, duration: 6 },
		model( ctx ) {
			const C = Object.assign( {}, this.defaults, ctx && ctx.inputs );
			const runs = getRunStreams( ctx, C.duration );
			function simulate( thresh, confirmN, blur, fps ) {
				const fRate = Math.max( 2, Math.round( fps ) ), dt = 1 / fRate, steps = Math.round( C.duration * fRate );
				const tArr = [], cArr = [];
				let streak = 0, trigT = null, falseAlarms = 0;
				const enterT = 1.5;
				for ( let s = 0; s <= steps; s++ ) {
					const t = s * dt;
					const inView = t >= enterT && t <= 4.8;
					const base = inView ? ( C.true_conf - blur * .48 ) : ( .18 + C.false_rate * .45 );
					const spike = ! inView && C.false_rate > .04 && ( s % Math.max( 3, Math.round( 1 / Math.max( .05, C.false_rate ) ) ) === 2 ) ? ( .38 + C.false_rate * .8 ) : 0;
					const c = Math.max( 0, Math.min( .99, base + spike + detNoise( s * 3 + 7, .06 + blur * .1 ) ) );
					if ( c >= thresh ) streak++; else streak = 0;
					if ( streak >= confirmN ) {
						if ( ! inView ) falseAlarms++;
						else if ( trigT === null ) trigT = t;
					}
					tArr.push( t ); cArr.push( c );
				}
				const latMs = trigT === null ? null : Math.max( 0, ( trigT - enterT ) * 1000 );
				const travelCm = latMs === null ? null : C.v_car * ( latMs / 1000 ) * 100;
				return { t: tArr, c: cArr, enterT, trigT, latMs, travelCm, falseAlarms };
			}
			return { C, runs, simulate };
		},
		check( ctx ) {
			const M = this.model( ctx ), C = M.C;
			const base = M.simulate( C.conf_thresh, C.confirm_frames, C.blur, C.fps );
			return checkAgainstRun( base.t, base.c, M.runs, .15, '%', 100, 'QCar 2 perception gate model' );
		},
		mount( root, ctx ) {
			try {
				const M = this.model( ctx ), { C, runs, simulate } = M;
				const uid = 'uf' + ( ++uidSeq ) + '-';
				root.innerHTML = `
				<div class="ufs">
					<div class="ufs-ctrls">
						<div class="ufs-ctl"><label for="${ uid }vth"><span>Confidence threshold</span><output id="${ uid }vthv"></output></label><input id="${ uid }vth" type="range" min="0.25" max="0.95" step="0.02"></div>
						<div class="ufs-ctl"><label for="${ uid }vfr"><span>Confirm frames (vote)</span><output id="${ uid }vfrv"></output></label><input id="${ uid }vfr" type="range" min="1" max="10" step="1"></div>
						<div class="ufs-ctl"><label for="${ uid }vbl"><span>Motion blur / low light</span><output id="${ uid }vblv"></output></label><input id="${ uid }vbl" type="range" min="0" max="0.6" step="0.02"></div>
						<div class="ufs-ctl"><label for="${ uid }vfps"><span>Camera FPS</span><output id="${ uid }vfpsv"></output></label><input id="${ uid }vfps" type="range" min="5" max="30" step="1"></div>
						<div class="ufs-presets" id="${ uid }vp">
							<button type="button" data-p="orig" aria-pressed="false">Project tuning</button><button type="button" data-p="strict" aria-pressed="false">Strict lock</button>
							<button type="button" data-p="novote" aria-pressed="false">1-frame (glare)</button><button type="button" data-p="blurry" aria-pressed="false">Heavy blur</button>
						</div>
					</div>
					<div class="ufs-view">
						<div class="ufs-verdict" id="${ uid }vvbox" aria-live="polite"><b id="${ uid }vvn"></b><span id="${ uid }vv1"></span></div>
						<div class="ufs-cv"><div class="ufs-cvh"><h4>Detector confidence &amp; voting gate</h4><div class="ufs-legend"><span><i style="color:#0B8A7A"></i>Frame score</span><span><i class="d" style="color:#D9480F"></i>Threshold</span>
							${ runs.map( ( r, i ) => `<label><input type="checkbox" data-run="${ i }" checked> <i class="d" style="color:${ r.color }"></i>${ esc( r.label ) }</label>` ).join( '' ) }</div></div>
							<canvas class="ufs-plot" id="${ uid }vchart" role="img" aria-label="Detection confidence over time"></canvas></div>
						<details class="ufs-real"><summary>How real is this?</summary><p>Simulates frame-by-frame confidence around a sign/signal entering view at t = 1.5 s, requiring consecutive frames above threshold before triggering action.</p></details>
					</div>
				</div>`;
				const $ = id => root.querySelector( '#' + uid + id );
				const ORIG = { thresh: C.conf_thresh, frames: Math.round( C.confirm_frames ), blur: C.blur, fps: Math.round( C.fps ) }, st = Object.assign( {}, ORIG );
				let sim = null, alive = true;
				function compute() {
					sim = simulate( st.thresh, st.frames, st.blur, st.fps );
					const el = $( 'vvbox' ); el.classList.remove( 'is-bad', 'is-good' );
					if ( sim.falseAlarms > 0 ) { el.classList.add( 'is-bad' ); $( 'vvn' ).innerHTML = sim.falseAlarms + '<small>false trigger' + ( sim.falseAlarms > 1 ? 's' : '' ) + '</small>'; $( 'vv1' ).textContent = 'Too few vote frames or threshold too low before target entered view.'; }
					else if ( sim.latMs === null ) { el.classList.add( 'is-bad' ); $( 'vvn' ).innerHTML = 'Missed<small>target</small>'; $( 'vv1' ).textContent = 'Confidence never stayed above threshold for ' + st.frames + ' frames.'; }
					else {
						if ( sim.latMs <= 350 ) el.classList.add( 'is-good' );
						$( 'vvn' ).innerHTML = Math.round( sim.latMs ) + '<small>ms delay</small>';
						$( 'vv1' ).textContent = 'Confirmed after ' + st.frames + ' frames (' + sim.travelCm.toFixed( 0 ) + ' cm driven while confirming).';
					}
					draw();
				}
				function sync() {
					$( 'vth' ).value = st.thresh; $( 'vfr' ).value = st.frames; $( 'vbl' ).value = st.blur; $( 'vfps' ).value = st.fps;
					$( 'vthv' ).textContent = Math.round( st.thresh * 100 ) + '%'; $( 'vfrv' ).textContent = st.frames + ' frames';
					$( 'vblv' ).textContent = Math.round( st.blur * 100 ) + '%'; $( 'vfpsv' ).textContent = st.fps + ' Hz';
					compute();
				}
				function preset( n ) {
					const m = { orig: ORIG, strict: { thresh: .78, frames: 6, blur: C.blur, fps: ORIG.fps }, novote: { thresh: .45, frames: 1, blur: .08, fps: ORIG.fps }, blurry: { thresh: C.conf_thresh, frames: ORIG.frames, blur: .55, fps: 10 } };
					Object.assign( st, m[ n ] ); root.querySelectorAll( '#' + uid + 'vp button' ).forEach( b => { const on = b.dataset.p === n; b.classList.toggle( 'is-on', on ); b.setAttribute( 'aria-pressed', on ? 'true' : 'false' ); } ); sync();
				}
				const clr = () => root.querySelectorAll( '#' + uid + 'vp button' ).forEach( b => { b.classList.remove( 'is-on' ); b.setAttribute( 'aria-pressed', 'false' ); } );
				[ [ 'vth', 'thresh' ], [ 'vfr', 'frames' ], [ 'vbl', 'blur' ], [ 'vfps', 'fps' ] ].forEach( ( [ id, k ] ) => $( id ).addEventListener( 'input', e => { st[ k ] = +e.target.value; clr(); sync(); } ) );
				root.querySelectorAll( '#' + uid + 'vp button' ).forEach( b => b.addEventListener( 'click', () => preset( b.dataset.p ) ) );
				root.querySelectorAll( '[data-run]' ).forEach( cb => cb.addEventListener( 'change', draw ) );
				function draw() {
					if ( ! alive || ! sim ) return;
					const ser = [ { p: sim.t.map( ( t, i ) => [ t, sim.c[ i ] ] ), c: '#0B8A7A', w: 2.3 } ];
					root.querySelectorAll( '[data-run]' ).forEach( cb => { if ( cb.checked ) { const r = runs[ +cb.dataset.run ]; ser.push( { p: r.pts, c: r.color, w: 1.4, d: [ 5, 4 ] } ); } } );
					const guides = [ { band: [ sim.enterT, 4.8 ], color: 'rgba(11,138,122,.08)', label: 'target in view', textColor: '#067647' }, { y: st.thresh, color: '#D9480F' } ];
					if ( sim.trigT !== null ) guides.push( { x: sim.trigT, color: '#0F1720' } );
					drawSeriesPlot( $( 'vchart' ), 225, C.duration, 1, ser, 0, 1.02, v => Math.round( v * 100 ) + '%', guides );
				}
				preset( 'orig' );
				const ro = new ResizeObserver( () => draw() ); ro.observe( root );
				return () => { alive = false; ro.disconnect(); };
			} catch {
				root.innerHTML = '<p class="ufs-note">Could not render simulation.</p>';
				return () => {};
			}
		},
	};

	/* ==================================================================
	   lane_keep: Camera vision lane keeping along an S-curve track.
	   ================================================================== */
	const laneKeep = {
		label: 'Lane keeping',
		defaults: { lookahead: .45, k_lat: 1.4, lane_width: .36, v_ref: .5, occlusion: .1, cam_bias: 0, wheelbase: .256, duration: 10 },
		model( ctx ) {
			const C = Object.assign( {}, this.defaults, ctx && ctx.inputs ), DT = .02;
			const runs = getRunStreams( ctx, C.duration );
			const laneY = x => .32 * Math.sin( x * .9 );
			function simulate( look, kLat, occl, bias ) {
				let x = 0, y = 0, th = Math.atan( .32 * .9 ), lastDelta = 0, failT = null;
				const tArr = [], eArr = [], carPts = [], lanePts = [], steps = Math.round( C.duration / DT );
				for ( let s = 0; s <= steps; s++ ) {
					const t = s * DT;
					const trueE = y - laneY( x );
					const dropped = occl > 0 && ( ( s % 25 ) / 25 ) < occl;
					if ( ! dropped ) {
						const tx = x + look * Math.cos( th );
						const ty = laneY( tx ) + bias;
						const desired = Math.atan2( ty - y, Math.max( .05, tx - x ) );
						lastDelta = Math.max( -.52, Math.min( .52, kLat * ( desired - th ) ) );
					}
					if ( failT === null && Math.abs( trueE ) > C.lane_width * .5 ) failT = t;
					x += C.v_ref * Math.cos( th ) * DT;
					y += C.v_ref * Math.sin( th ) * DT;
					th += C.v_ref / Math.max( .1, C.wheelbase ) * Math.tan( lastDelta ) * DT;
					if ( s % 2 === 0 ) { tArr.push( t ); eArr.push( trueE ); carPts.push( [ x, y ] ); lanePts.push( [ x, laneY( x ) ] ); }
				}
				const rms = Math.sqrt( eArr.reduce( ( a, e ) => a + e * e, 0 ) / Math.max( 1, eArr.length ) );
				return { t: tArr, e: eArr, carPts, lanePts, rms, failT };
			}
			return { C, runs, simulate };
		},
		check( ctx ) {
			const M = this.model( ctx ), C = M.C;
			const base = M.simulate( C.lookahead, C.k_lat, C.occlusion, C.cam_bias );
			return checkAgainstRun( base.t, base.e, M.runs, .06, 'mm', 1000, 'QCar 2 lane-keeping model' );
		},
		mount( root, ctx ) {
			try {
				const M = this.model( ctx ), { C, runs, simulate } = M;
				const uid = 'uf' + ( ++uidSeq ) + '-';
				root.innerHTML = `
				<div class="ufs">
					<div class="ufs-ctrls">
						<div class="ufs-ctl"><label for="${ uid }lkl"><span>Lookahead distance</span><output id="${ uid }lklv"></output></label><input id="${ uid }lkl" type="range" min="0.15" max="1.0" step="0.05"></div>
						<div class="ufs-ctl"><label for="${ uid }lkg"><span>Lateral gain</span><output id="${ uid }lkgv"></output></label><input id="${ uid }lkg" type="range" min="0.4" max="3.0" step="0.1"></div>
						<div class="ufs-ctl"><label for="${ uid }lko"><span>Dashed / occluded lane</span><output id="${ uid }lkov"></output></label><input id="${ uid }lko" type="range" min="0" max="0.85" step="0.05"></div>
						<div class="ufs-ctl"><label for="${ uid }lkb"><span>Camera mount offset</span><output id="${ uid }lkbv"></output></label><input id="${ uid }lkb" type="range" min="-0.12" max="0.12" step="0.01"></div>
						<div class="ufs-presets" id="${ uid }lkp">
							<button type="button" data-p="orig" aria-pressed="false">Baseline</button><button type="button" data-p="short" aria-pressed="false">Short lookahead</button>
							<button type="button" data-p="occluded" aria-pressed="false">75% occluded</button><button type="button" data-p="crooked" aria-pressed="false">Offset camera</button>
						</div>
					</div>
					<div class="ufs-view">
						<div class="ufs-verdict" id="${ uid }lkvbox" aria-live="polite"><b id="${ uid }lkvn"></b><span id="${ uid }lkv1"></span></div>
						<div class="ufs-cv"><div class="ufs-cvh"><h4>Track path</h4><div class="ufs-legend"><span><i class="d" style="color:#9AA7B4"></i>Lane center</span><span><i style="color:#0B8A7A"></i>Car path</span></div></div><canvas class="ufs-plot" id="${ uid }lkmap" role="img" aria-label="S-curve lane and car trajectory"></canvas></div>
						<div class="ufs-cv"><div class="ufs-cvh"><h4>Lane center error</h4><div class="ufs-legend"><span><i style="color:#0B8A7A"></i>Simulated</span>
							${ runs.map( ( r, i ) => `<label><input type="checkbox" data-run="${ i }" checked> <i class="d" style="color:${ r.color }"></i>${ esc( r.label ) }</label>` ).join( '' ) }</div></div>
							<canvas class="ufs-plot" id="${ uid }lkchart" role="img" aria-label="Lateral lane error over time"></canvas></div>
						<details class="ufs-real"><summary>How real is this?</summary><p>Models pure-pursuit / centroid lane keeping on QCar 2 holding steering across missing lane segments within a ${( C.lane_width * 100 ).toFixed( 0 )} cm wide lane.</p></details>
					</div>
				</div>`;
				const $ = id => root.querySelector( '#' + uid + id );
				const ORIG = { look: C.lookahead, kLat: C.k_lat, occl: C.occlusion, bias: C.cam_bias }, st = Object.assign( {}, ORIG );
				let sim = null, alive = true;
				function compute() {
					sim = simulate( st.look, st.kLat, st.occl, st.bias );
					const el = $( 'lkvbox' ); el.classList.remove( 'is-bad', 'is-good' );
					if ( sim.failT !== null ) { el.classList.add( 'is-bad' ); $( 'lkvn' ).innerHTML = 'Left lane<small>@ ' + sim.failT.toFixed( 1 ) + ' s</small>'; $( 'lkv1' ).textContent = 'Exited the ' + ( C.lane_width * 100 ).toFixed( 0 ) + ' cm lane corridor.'; }
					else { el.classList.add( 'is-good' ); $( 'lkvn' ).innerHTML = ( sim.rms * 1000 ).toFixed( 1 ) + '<small>mm RMS</small>'; $( 'lkv1' ).textContent = 'Stayed inside the lane for all ' + C.duration + ' s.'; }
					draw();
				}
				function sync() {
					$( 'lkl' ).value = st.look; $( 'lkg' ).value = st.kLat; $( 'lko' ).value = st.occl; $( 'lkb' ).value = st.bias;
					$( 'lklv' ).textContent = st.look.toFixed( 2 ) + ' m'; $( 'lkgv' ).textContent = st.kLat.toFixed( 1 );
					$( 'lkov' ).textContent = Math.round( st.occl * 100 ) + '%'; $( 'lkbv' ).textContent = Math.round( st.bias * 100 ) + ' cm';
					compute();
				}
				function preset( n ) {
					const m = { orig: ORIG, short: { look: .18, kLat: 2.6, occl: 0, bias: 0 }, occluded: { look: C.lookahead, kLat: C.k_lat, occl: .75, bias: 0 }, crooked: { look: C.lookahead, kLat: C.k_lat, occl: .1, bias: .1 } };
					Object.assign( st, m[ n ] ); root.querySelectorAll( '#' + uid + 'lkp button' ).forEach( b => { const on = b.dataset.p === n; b.classList.toggle( 'is-on', on ); b.setAttribute( 'aria-pressed', on ? 'true' : 'false' ); } ); sync();
				}
				const clr = () => root.querySelectorAll( '#' + uid + 'lkp button' ).forEach( b => { b.classList.remove( 'is-on' ); b.setAttribute( 'aria-pressed', 'false' ); } );
				[ [ 'lkl', 'look' ], [ 'lkg', 'kLat' ], [ 'lko', 'occl' ], [ 'lkb', 'bias' ] ].forEach( ( [ id, k ] ) => $( id ).addEventListener( 'input', e => { st[ k ] = +e.target.value; clr(); sync(); } ) );
				root.querySelectorAll( '#' + uid + 'lkp button' ).forEach( b => b.addEventListener( 'click', () => preset( b.dataset.p ) ) );
				root.querySelectorAll( '[data-run]' ).forEach( cb => cb.addEventListener( 'change', draw ) );
				function draw() {
					if ( ! alive || ! sim ) return;
					const mc = $( 'lkmap' );
					if ( ( mc.clientWidth || 0 ) > 60 ) {
						const h = 165, { g, w } = canvas( mc, h ), pad = 20, maxX = Math.max( 1, sim.lanePts[ sim.lanePts.length - 1 ][ 0 ] );
						let minY = -C.lane_width, maxY = C.lane_width;
						sim.lanePts.concat( sim.carPts ).forEach( p => { minY = Math.min( minY, p[ 1 ] ); maxY = Math.max( maxY, p[ 1 ] ); } );
						minY -= C.lane_width * .7; maxY += C.lane_width * .7;
						const ySpan = Math.max( .4, maxY - minY ), yScale = ( h - 2 * pad ) / ySpan;
						const X = x => pad + x / maxX * ( w - 2 * pad ), Y = y => h - pad - ( y - minY ) * yScale;
						g.clearRect( 0, 0, w, h ); g.lineJoin = 'round';
						g.strokeStyle = '#E6EBEF'; g.lineWidth = Math.max( 10, Math.min( 44, C.lane_width * yScale ) ); g.beginPath();
						sim.lanePts.forEach( ( p, i ) => ( i ? g.lineTo( X( p[ 0 ] ), Y( p[ 1 ] ) ) : g.moveTo( X( p[ 0 ] ), Y( p[ 1 ] ) ) ) ); g.stroke();
						g.strokeStyle = '#9AA7B4'; g.lineWidth = 1; g.setLineDash( [ 4, 4 ] ); g.stroke(); g.setLineDash( [] );
						g.strokeStyle = sim.failT !== null ? '#B42318' : '#0B8A7A'; g.lineWidth = 2.6; g.beginPath();
						sim.carPts.forEach( ( p, i ) => ( i ? g.lineTo( X( p[ 0 ] ), Y( p[ 1 ] ) ) : g.moveTo( X( p[ 0 ] ), Y( p[ 1 ] ) ) ) ); g.stroke();
					}
					const lim = C.lane_width * .5;
					const ser = [ { p: sim.t.map( ( t, i ) => [ t, sim.e[ i ] ] ), c: '#0B8A7A', w: 2.3 } ];
					root.querySelectorAll( '[data-run]' ).forEach( cb => { if ( cb.checked ) { const r = runs[ +cb.dataset.run ]; ser.push( { p: r.pts, c: r.color, w: 1.4, d: [ 5, 4 ] } ); } } );
					drawSeriesPlot( $( 'lkchart' ), 185, C.duration, 2, ser, -lim * 1.25, lim * 1.25, v => Math.round( v * 1000 ) + ' mm', [ { y: lim, color: '#D9480F' }, { y: -lim, color: '#D9480F' } ] );
				}
				preset( 'orig' );
				const ro = new ResizeObserver( () => draw() ); ro.observe( root );
				return () => { alive = false; ro.disconnect(); };
			} catch {
				root.innerHTML = '<p class="ufs-note">Could not render simulation.</p>';
				return () => {};
			}
		},
	};

	/* ==================================================================
	   localization_ekf: Odometry + IMU + LiDAR scan EKF drift model.
	   ================================================================== */
	const localizationEkf = {
		label: 'Localization & drift',
		defaults: { wheel_slip: .04, imu_bias: .015, scan_rate: 5, scan_drop: 0, r_meas: .04, v_ref: .5, duration: 20 },
		model( ctx ) {
			const C = Object.assign( {}, this.defaults, ctx && ctx.inputs ), DT = .05;
			const runs = getRunStreams( ctx, C.duration );
			const routeS = ( ( ctx && ctx.streams ) || [] ).find( s => s.role === 'route' && ! s.error );
			const rc = routeS ? cols( routeS ) : [];
			const route = rc.length >= 2 ? rc[ 0 ].map( ( x, i ) => [ x, rc[ 1 ][ i ] ] ).filter( p => p[ 0 ] !== null && p[ 1 ] !== null ) : null;
			function truthAt( t ) {
				if ( route && route.length >= 2 ) {
					const idx = Math.min( route.length - 1, Math.floor( t / Math.max( .1, C.duration ) * ( route.length - 1 ) ) );
					return route[ idx ];
				}
				const a = t * .32;
				return [ 1.4 * Math.cos( a ), .9 * Math.sin( a ) ];
			}
			function simulate( slip, bias, drop, rMeas ) {
				const steps = Math.round( C.duration / DT );
				let p0 = truthAt( 0 ), p1 = truthAt( DT ), ex = p0[ 0 ], ey = p0[ 1 ], eth = Math.atan2( p1[ 1 ] - p0[ 1 ], p1[ 0 ] - p0[ 0 ] );
				const tArr = [], errArr = [], tPts = [], ePts = [];
				let se = 0, maxE = 0;
				const scanEvery = Math.max( 1, Math.round( ( 1 / Math.max( .5, C.scan_rate ) ) / DT ) );
				for ( let s = 0; s <= steps; s++ ) {
					const t = s * DT, tr = truthAt( t ), nxt = truthAt( t + DT );
					const vx = ( nxt[ 0 ] - tr[ 0 ] ) / DT, vy = ( nxt[ 1 ] - tr[ 1 ] ) / DT;
					const trueV = Math.hypot( vx, vy ), trueW = Math.atan2( Math.sin( Math.atan2( vy, vx ) - eth ), Math.cos( Math.atan2( vy, vx ) - eth ) ) / DT * .15;
					ex += trueV * ( 1 - slip ) * Math.cos( eth ) * DT;
					ey += trueV * ( 1 - slip ) * Math.sin( eth ) * DT;
					eth += ( trueW + bias ) * DT;
					const hasScan = ( s % scanEvery === 0 ) && ( ( ( s / scanEvery ) % 10 ) / 10 >= drop );
					if ( hasScan && rMeas < .5 ) {
						const k = .45 / ( 1 + rMeas * 8 );
						ex += k * ( tr[ 0 ] + detNoise( s + 3, rMeas ) - ex );
						ey += k * ( tr[ 1 ] + detNoise( s + 9, rMeas ) - ey );
						const thT = Math.atan2( nxt[ 1 ] - tr[ 1 ], nxt[ 0 ] - tr[ 0 ] );
						eth += k * Math.atan2( Math.sin( thT - eth ), Math.cos( thT - eth ) );
					}
					const err = Math.hypot( tr[ 0 ] - ex, tr[ 1 ] - ey );
					se += err * err; maxE = Math.max( maxE, err );
					if ( s % 2 === 0 ) { tArr.push( t ); errArr.push( err ); tPts.push( tr ); ePts.push( [ ex, ey ] ); }
				}
				return { t: tArr, err: errArr, tPts, ePts, rms: Math.sqrt( se / ( steps + 1 ) ), maxE };
			}
			return { C, runs, simulate };
		},
		check( ctx ) {
			const M = this.model( ctx ), C = M.C;
			const base = M.simulate( C.wheel_slip, C.imu_bias, C.scan_drop, C.r_meas );
			return checkAgainstRun( base.t, base.err, M.runs, .1, 'mm', 1000, 'QCar 2 EKF localization model' );
		},
		mount( root, ctx ) {
			try {
				const M = this.model( ctx ), { C, runs, simulate } = M;
				const uid = 'uf' + ( ++uidSeq ) + '-';
				root.innerHTML = `
				<div class="ufs">
					<div class="ufs-ctrls">
						<div class="ufs-ctl"><label for="${ uid }esl"><span>Wheel slip</span><output id="${ uid }eslv"></output></label><input id="${ uid }esl" type="range" min="0" max="0.35" step="0.01"></div>
						<div class="ufs-ctl"><label for="${ uid }ebi"><span>IMU gyro drift</span><output id="${ uid }ebiv"></output></label><input id="${ uid }ebi" type="range" min="0" max="0.2" step="0.005"></div>
						<div class="ufs-ctl"><label for="${ uid }edr"><span>LiDAR scan dropout</span><output id="${ uid }edrv"></output></label><input id="${ uid }edr" type="range" min="0" max="1" step="0.1"></div>
						<div class="ufs-ctl"><label for="${ uid }ern"><span>Scan noise R</span><output id="${ uid }ernv"></output></label><input id="${ uid }ern" type="range" min="0.01" max="0.25" step="0.01"></div>
						<div class="ufs-presets" id="${ uid }ep">
							<button type="button" data-p="orig" aria-pressed="false">Fused EKF</button><button type="button" data-p="odom_only" aria-pressed="false">No LiDAR (dead-reckon)</button>
							<button type="button" data-p="slip" aria-pressed="false">Wet floor slip</button><button type="button" data-p="gyro" aria-pressed="false">Uncalibrated IMU</button>
						</div>
					</div>
					<div class="ufs-view">
						<div class="ufs-verdict" id="${ uid }evbox" aria-live="polite"><b id="${ uid }evn"></b><span id="${ uid }ev1"></span></div>
						<div class="ufs-cv"><div class="ufs-cvh"><h4>2D trajectory</h4><div class="ufs-legend"><span><i class="d" style="color:#9AA7B4"></i>True path</span><span><i style="color:#0B8A7A"></i>EKF estimate</span></div></div><canvas class="ufs-plot" id="${ uid }emap" role="img" aria-label="True path vs EKF estimated path"></canvas></div>
						<div class="ufs-cv"><div class="ufs-cvh"><h4>Position drift</h4><div class="ufs-legend"><span><i style="color:#0B8A7A"></i>Estimated error</span>
							${ runs.map( ( r, i ) => `<label><input type="checkbox" data-run="${ i }" checked> <i class="d" style="color:${ r.color }"></i>${ esc( r.label ) }</label>` ).join( '' ) }</div></div>
							<canvas class="ufs-plot" id="${ uid }echart" role="img" aria-label="Localization error over time"></canvas></div>
						<details class="ufs-real"><summary>How real is this?</summary><p>Fuses wheel odometry and IMU prediction with periodic scan corrections along the project route (or default QCar 2 oval track).</p></details>
					</div>
				</div>`;
				const $ = id => root.querySelector( '#' + uid + id );
				const ORIG = { slip: C.wheel_slip, bias: C.imu_bias, drop: C.scan_drop, rMeas: C.r_meas }, st = Object.assign( {}, ORIG );
				let sim = null, alive = true;
				function compute() {
					sim = simulate( st.slip, st.bias, st.drop, st.rMeas );
					const el = $( 'evbox' ); el.classList.remove( 'is-bad', 'is-good' );
					if ( sim.maxE > .25 ) { el.classList.add( 'is-bad' ); $( 'evn' ).innerHTML = ( sim.maxE * 100 ).toFixed( 0 ) + '<small>cm peak drift</small>'; $( 'ev1' ).textContent = st.drop >= .9 ? 'Odometry-only drifts without scan updates.' : 'High drift — recalibrate IMU or reduce slip.'; }
					else { el.classList.add( 'is-good' ); $( 'evn' ).innerHTML = ( sim.rms * 1000 ).toFixed( 0 ) + '<small>mm RMS</small>'; $( 'ev1' ).textContent = 'Filter stays locked onto the track.'; }
					draw();
				}
				function sync() {
					$( 'esl' ).value = st.slip; $( 'ebi' ).value = st.bias; $( 'edr' ).value = st.drop; $( 'ern' ).value = st.rMeas;
					$( 'eslv' ).textContent = Math.round( st.slip * 100 ) + '%'; $( 'ebiv' ).textContent = st.bias.toFixed( 3 ) + ' rad/s';
					$( 'edrv' ).textContent = Math.round( st.drop * 100 ) + '%'; $( 'ernv' ).textContent = Math.round( st.rMeas * 100 ) + ' cm';
					compute();
				}
				function preset( n ) {
					const m = { orig: ORIG, odom_only: { slip: C.wheel_slip, bias: .04, drop: 1, rMeas: C.r_meas }, slip: { slip: .25, bias: C.imu_bias, drop: .3, rMeas: C.r_meas }, gyro: { slip: C.wheel_slip, bias: .15, drop: .2, rMeas: C.r_meas } };
					Object.assign( st, m[ n ] ); root.querySelectorAll( '#' + uid + 'ep button' ).forEach( b => { const on = b.dataset.p === n; b.classList.toggle( 'is-on', on ); b.setAttribute( 'aria-pressed', on ? 'true' : 'false' ); } ); sync();
				}
				const clr = () => root.querySelectorAll( '#' + uid + 'ep button' ).forEach( b => { b.classList.remove( 'is-on' ); b.setAttribute( 'aria-pressed', 'false' ); } );
				[ [ 'esl', 'slip' ], [ 'ebi', 'bias' ], [ 'edr', 'drop' ], [ 'ern', 'rMeas' ] ].forEach( ( [ id, k ] ) => $( id ).addEventListener( 'input', e => { st[ k ] = +e.target.value; clr(); sync(); } ) );
				root.querySelectorAll( '#' + uid + 'ep button' ).forEach( b => b.addEventListener( 'click', () => preset( b.dataset.p ) ) );
				root.querySelectorAll( '[data-run]' ).forEach( cb => cb.addEventListener( 'change', draw ) );
				function draw() {
					if ( ! alive || ! sim ) return;
					const mc = $( 'emap' );
					if ( ( mc.clientWidth || 0 ) > 60 ) {
						const all = sim.tPts.concat( sim.ePts ), bb = [ Infinity, Infinity, -Infinity, -Infinity ];
						all.forEach( p => { bb[ 0 ] = Math.min( bb[ 0 ], p[ 0 ] ); bb[ 1 ] = Math.min( bb[ 1 ], p[ 1 ] ); bb[ 2 ] = Math.max( bb[ 2 ], p[ 0 ] ); bb[ 3 ] = Math.max( bb[ 3 ], p[ 1 ] ); } );
						const { g, w } = canvas( mc, 200 ), pad = 18, sc = Math.min( ( w - 2 * pad ) / Math.max( .2, bb[ 2 ] - bb[ 0 ] ), ( 200 - 2 * pad ) / Math.max( .2, bb[ 3 ] - bb[ 1 ] ) );
						const ox = ( w - sc * ( bb[ 2 ] - bb[ 0 ] ) ) / 2, oy = ( 200 - sc * ( bb[ 3 ] - bb[ 1 ] ) ) / 2;
						const X = x => ox + ( x - bb[ 0 ] ) * sc, Y = y => 200 - ( oy + ( y - bb[ 1 ] ) * sc );
						g.clearRect( 0, 0, w, 200 ); g.strokeStyle = '#9AA7B4'; g.lineWidth = 1.6; g.setLineDash( [ 4, 4 ] );
						g.beginPath(); sim.tPts.forEach( ( p, i ) => ( i ? g.lineTo( X( p[ 0 ] ), Y( p[ 1 ] ) ) : g.moveTo( X( p[ 0 ] ), Y( p[ 1 ] ) ) ) ); g.stroke(); g.setLineDash( [] );
						const col = sim.maxE > .25 ? '#B42318' : '#0B8A7A';
						g.strokeStyle = col; g.lineWidth = 2.4;
						g.beginPath(); sim.ePts.forEach( ( p, i ) => ( i ? g.lineTo( X( p[ 0 ] ), Y( p[ 1 ] ) ) : g.moveTo( X( p[ 0 ] ), Y( p[ 1 ] ) ) ) ); g.stroke();
						if ( sim.tPts.length ) {
							g.fillStyle = '#0F1720'; g.beginPath(); g.arc( X( sim.tPts[ 0 ][ 0 ] ), Y( sim.tPts[ 0 ][ 1 ] ), 4, 0, Math.PI * 2 ); g.fill();
							const end = sim.ePts[ sim.ePts.length - 1 ];
							g.strokeStyle = col; g.lineWidth = 2; g.beginPath(); g.arc( X( end[ 0 ] ), Y( end[ 1 ] ), 4.5, 0, Math.PI * 2 ); g.stroke();
						}
					}
					const ser = [ { p: sim.t.map( ( t, i ) => [ t, sim.err[ i ] ] ), c: '#0B8A7A', w: 2.3 } ];
					root.querySelectorAll( '[data-run]' ).forEach( cb => { if ( cb.checked ) { const r = runs[ +cb.dataset.run ]; ser.push( { p: r.pts, c: r.color, w: 1.4, d: [ 5, 4 ] } ); } } );
					drawSeriesPlot( $( 'echart' ), 185, C.duration, 4, ser, 0, Math.max( .3, sim.maxE * 1.15 ), v => Math.round( v * 100 ) + ' cm', [ { y: .25, color: '#D9480F' } ] );
				}
				preset( 'orig' );
				const ro = new ResizeObserver( () => draw() ); ro.observe( root );
				return () => { alive = false; ro.disconnect(); };
			} catch {
				root.innerHTML = '<p class="ufs-note">Could not render simulation.</p>';
				return () => {};
			}
		},
	};

	/* ==================================================================
	   mission_fsm: Intersection / traffic rules finite-state machine.
	   ================================================================== */
	const missionFsm = {
		label: 'Intersection & rules',
		defaults: { v_approach: .55, d_stop_line: 2.0, stop_hold: 3.0, signal_delay: .15, a_brake: 1.2, red_duration: 4.0, duration: 10 },
		model( ctx ) {
			const C = Object.assign( {}, this.defaults, ctx && ctx.inputs ), DT = .02;
			const runs = getRunStreams( ctx, C.duration );
			function simulate( vApp, holdReq, sigDelay, aBrake ) {
				let x = 0, v = Math.max( .05, vApp ), state = 'CRUISE', holdTimer = 0, cleared = false, crossedStop = false;
				let overshoot = 0, minHoldDone = 0, violated = false, firstBrakeT = null;
				const tArr = [], vArr = [], stTimeline = [], steps = Math.round( C.duration / DT );
				for ( let s = 0; s <= steps; s++ ) {
					const t = s * DT, rem = C.d_stop_line - x, stopDist = ( v * v ) / ( 2 * Math.max( .2, aBrake ) ) + v * sigDelay + .06;
					if ( ! cleared ) {
						if ( state === 'CRUISE' && rem <= Math.max( .5, stopDist + .25 ) ) state = 'APPROACH';
						if ( ( state === 'APPROACH' || state === 'CRUISE' ) && rem <= stopDist ) { state = 'BRAKE'; if ( firstBrakeT === null ) firstBrakeT = t; }
						if ( state === 'BRAKE' ) {
							if ( t - ( firstBrakeT ?? t ) >= sigDelay ) v = Math.max( 0, v - aBrake * DT );
							if ( v <= .01 ) { v = 0; state = 'STOP_HOLD'; }
						} else if ( state === 'STOP_HOLD' ) {
							holdTimer += DT;
							minHoldDone = holdTimer;
							if ( holdTimer >= holdReq && t >= C.red_duration ) { state = 'CLEAR'; cleared = true; }
						}
					} else {
						v = Math.min( vApp, v + .9 * DT );
					}
					x += v * DT;
					if ( x > C.d_stop_line && ! crossedStop ) {
						crossedStop = true;
						if ( ! cleared && ( state !== 'STOP_HOLD' || holdTimer < holdReq ) ) overshoot = Math.max( overshoot, x - C.d_stop_line );
						if ( t < C.red_duration ) violated = true;
					}
					if ( ! cleared && x > C.d_stop_line ) overshoot = Math.max( overshoot, x - C.d_stop_line );
					if ( s % 2 === 0 ) { tArr.push( t ); vArr.push( v ); stTimeline.push( state ); }
				}
				return { t: tArr, v: vArr, states: stTimeline, overshoot, minHoldDone, violated, cleared };
			}
			return { C, runs, simulate };
		},
		check( ctx ) {
			const M = this.model( ctx ), C = M.C;
			const base = M.simulate( C.v_approach, C.stop_hold, C.signal_delay, C.a_brake );
			return checkAgainstRun( base.t, base.v, M.runs, .15, 'mm/s', 1000, 'QCar 2 intersection FSM model' );
		},
		mount( root, ctx ) {
			try {
				const M = this.model( ctx ), { C, runs, simulate } = M;
				const uid = 'uf' + ( ++uidSeq ) + '-';
				const ST_COL = { CRUISE: '#0B8A7A', APPROACH: '#1570EF', BRAKE: '#D97706', STOP_HOLD: '#7C3AED', CLEAR: '#067647' };
				root.innerHTML = `
				<div class="ufs">
					<div class="ufs-ctrls">
						<div class="ufs-ctl"><label for="${ uid }fv"><span>Approach speed</span><output id="${ uid }fvv"></output></label><input id="${ uid }fv" type="range" min="0.2" max="1.2" step="0.05"></div>
						<div class="ufs-ctl"><label for="${ uid }fhold"><span>Stop-sign hold time</span><output id="${ uid }fholdv"></output></label><input id="${ uid }fhold" type="range" min="0" max="5.0" step="0.2"></div>
						<div class="ufs-ctl"><label for="${ uid }fdel"><span>Sign/light delay</span><output id="${ uid }fdelv"></output></label><input id="${ uid }fdel" type="range" min="0" max="0.8" step="0.05"></div>
						<div class="ufs-ctl"><label for="${ uid }fab"><span>Brake decel</span><output id="${ uid }fabv"></output></label><input id="${ uid }fab" type="range" min="0.5" max="2.5" step="0.1"></div>
						<div class="ufs-presets" id="${ uid }fp">
							<button type="button" data-p="orig" aria-pressed="false">Compliant stop</button><button type="button" data-p="rolling" aria-pressed="false">Rolling stop</button>
							<button type="button" data-p="late" aria-pressed="false">Late sign read</button><button type="button" data-p="fast" aria-pressed="false">Speeding</button>
						</div>
					</div>
					<div class="ufs-view">
						<div class="ufs-verdict" id="${ uid }fvbox" aria-live="polite"><b id="${ uid }fvn"></b><span id="${ uid }fv1"></span></div>
						<div class="ufs-cv"><div class="ufs-cvh"><h4>State timeline</h4><div class="ufs-legend">${ Object.entries( ST_COL ).map( ( [ nm, col ] ) => `<span><i style="color:${ col };border-top-width:6px"></i>${ nm }</span>` ).join( '' ) }</div></div><canvas class="ufs-plot" id="${ uid }fstates" role="img" aria-label="Intersection state machine timeline"></canvas></div>
						<div class="ufs-cv"><div class="ufs-cvh"><h4>Intersection speed profile</h4><div class="ufs-legend"><span><i style="color:#0B8A7A"></i>Simulated</span>
							${ runs.map( ( r, i ) => `<label><input type="checkbox" data-run="${ i }" checked> <i class="d" style="color:${ r.color }"></i>${ esc( r.label ) }</label>` ).join( '' ) }</div></div>
							<canvas class="ufs-plot" id="${ uid }fchart" role="img" aria-label="Vehicle speed through intersection"></canvas></div>
						<details class="ufs-real"><summary>How real is this?</summary><p>Models QCar 2 finite-state intersection handling approaching a stop line at ${ C.d_stop_line.toFixed( 1 ) } m with a ${ C.red_duration.toFixed( 1 ) } s signal hold window.</p></details>
					</div>
				</div>`;
				const $ = id => root.querySelector( '#' + uid + id );
				const ORIG = { v: C.v_approach, hold: C.stop_hold, delay: C.signal_delay, aBrake: C.a_brake }, st = Object.assign( {}, ORIG );
				let sim = null, alive = true;
				function compute() {
					sim = simulate( st.v, st.hold, st.delay, st.aBrake );
					const el = $( 'fvbox' ); el.classList.remove( 'is-bad', 'is-good' );
					if ( sim.overshoot > .05 || sim.violated ) {
						el.classList.add( 'is-bad' );
						$( 'fvn' ).innerHTML = sim.overshoot > .05 ? '+' + ( sim.overshoot * 100 ).toFixed( 0 ) + '<small>cm past line</small>' : 'Violation<small>red/roll</small>';
						$( 'fv1' ).textContent = sim.violated ? 'Entered intersection before signal cleared.' : 'Overshot stop line due to speed or delay.';
					} else if ( sim.minHoldDone < 2.8 ) {
						el.classList.add( 'is-bad' );
						$( 'fvn' ).innerHTML = sim.minHoldDone.toFixed( 1 ) + '<small>s held</small>';
						$( 'fv1' ).textContent = 'Rolling stop — full 3.0 s stop-sign wait required.';
					} else {
						el.classList.add( 'is-good' );
						$( 'fvn' ).innerHTML = sim.minHoldDone.toFixed( 1 ) + '<small>s hold · OK</small>';
						$( 'fv1' ).textContent = 'Stopped before line, held wait window, and cleared safely.';
					}
					draw();
				}
				function sync() {
					$( 'fv' ).value = st.v; $( 'fhold' ).value = st.hold; $( 'fdel' ).value = st.delay; $( 'fab' ).value = st.aBrake;
					$( 'fvv' ).textContent = st.v.toFixed( 2 ) + ' m/s'; $( 'fholdv' ).textContent = st.hold.toFixed( 1 ) + ' s';
					$( 'fdelv' ).textContent = Math.round( st.delay * 1000 ) + ' ms'; $( 'fabv' ).textContent = st.aBrake.toFixed( 1 ) + ' m/s²';
					compute();
				}
				function preset( n ) {
					const m = { orig: ORIG, rolling: { v: C.v_approach, hold: 1.0, delay: C.signal_delay, aBrake: C.a_brake }, late: { v: C.v_approach, hold: C.stop_hold, delay: .65, aBrake: C.a_brake }, fast: { v: 1.15, hold: C.stop_hold, delay: .2, aBrake: .9 } };
					Object.assign( st, m[ n ] ); root.querySelectorAll( '#' + uid + 'fp button' ).forEach( b => { const on = b.dataset.p === n; b.classList.toggle( 'is-on', on ); b.setAttribute( 'aria-pressed', on ? 'true' : 'false' ); } ); sync();
				}
				const clr = () => root.querySelectorAll( '#' + uid + 'fp button' ).forEach( b => { b.classList.remove( 'is-on' ); b.setAttribute( 'aria-pressed', 'false' ); } );
				[ [ 'fv', 'v' ], [ 'fhold', 'hold' ], [ 'fdel', 'delay' ], [ 'fab', 'aBrake' ] ].forEach( ( [ id, k ] ) => $( id ).addEventListener( 'input', e => { st[ k ] = +e.target.value; clr(); sync(); } ) );
				root.querySelectorAll( '#' + uid + 'fp button' ).forEach( b => b.addEventListener( 'click', () => preset( b.dataset.p ) ) );
				root.querySelectorAll( '[data-run]' ).forEach( cb => cb.addEventListener( 'change', draw ) );
				function draw() {
					if ( ! alive || ! sim ) return;
					const sc = $( 'fstates' );
					if ( ( sc.clientWidth || 0 ) > 60 ) {
						const { g, w } = canvas( sc, 44 ), L = 14, W = w - 2 * L, n = sim.states.length;
						g.clearRect( 0, 0, w, 44 );
						sim.states.forEach( ( nm, i ) => { g.fillStyle = ST_COL[ nm ] || '#9AA7B4'; g.fillRect( L + ( i / n ) * W, 6, W / n + 1, 20 ); } );
						g.font = '11px Onest, sans-serif'; g.fillStyle = '#566270'; g.textBaseline = 'top';
						for ( let x = 0; x <= C.duration; x += 2 ) {
							g.textAlign = x === 0 ? 'left' : ( x === C.duration ? 'right' : 'center' );
							g.fillText( x + ' s', L + ( x / C.duration ) * W, 30 );
						}
					}
					const ser = [ { p: sim.t.map( ( t, i ) => [ t, sim.v[ i ] ] ), c: '#0B8A7A', w: 2.3 } ];
					root.querySelectorAll( '[data-run]' ).forEach( cb => { if ( cb.checked ) { const r = runs[ +cb.dataset.run ]; ser.push( { p: r.pts, c: r.color, w: 1.4, d: [ 5, 4 ] } ); } } );
					drawSeriesPlot( $( 'fchart' ), 185, C.duration, 2, ser, 0, Math.max( .8, st.v * 1.25 ), v => v.toFixed( 2 ), [ { band: [ 0, C.red_duration ], color: 'rgba(180,35,24,.07)', label: 'red / hold window', textColor: '#B42318' } ] );
				}
				preset( 'orig' );
				const ro = new ResizeObserver( () => draw() ); ro.observe( root );
				return () => { alive = false; ro.disconnect(); };
			} catch {
				root.innerHTML = '<p class="ufs-note">Could not render simulation.</p>';
				return () => {};
			}
		},
	};

	const REG = {
		path_follow: pathFollow,
		speed_loop: speedLoop,
		lidar_aeb: lidarAeb,
		vision_gate: visionGate,
		lane_keep: laneKeep,
		localization_ekf: localizationEkf,
		mission_fsm: missionFsm,
	};
	window.UnfoldTemplates = {
		has: id => !! REG[ id ],
		label: id => REG[ id ] ? REG[ id ].label : '',
		mount: ( el, id, ctx ) => REG[ id ].mount( el, ctx ),
		check: ( id, ctx ) => REG[ id ].check( ctx ),
	};
} )();
