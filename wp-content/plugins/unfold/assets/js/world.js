/**
 * 3D simulation of a world: the LiDAR map of every ready recording, the QCar 2 driving its real
 * path, the live LiDAR scan around it and the front camera, on one timeline.
 *
 * Files per recording (made by tools/session_export/world_worker.py, served to instructors only):
 *   map.bin    planar int16 x[n], y[n], z[n] (cm), uint8 reflectivity[n], uint8 hits[n]; n = size / 8
 *   map.json   summary (floor_z, duration, ...)
 *   path.json  {t[], x[], y[], z[], yaw[]}
 *   frames.json + frames-NNN.bin   JPEGs back to back, located by {t[], c[], o[], s[]}
 *   scans.json  + scans-NNN.bin    planar int16 x[n], y[n], z[n] (cm) per scan, located by {t[], c[], o[], n[]}
 * World frame: x forward (at the first scan of the first recording), y left, z up, metres.
 * Three.js frame: x = x, y = z, z = -y.
 */
( function () {
	'use strict';

	/* ---------- Interactive QCar 2 Drive Kinematics, Wall Collision & 2D LiDAR ---------- */
	const DRIVE = {
		maxFwd: 2.2,
		maxRev: -1.1,
		accel: 3.2,
		brake: 5.5,
		drag: 1.8,
		maxSteer: 0.52,
		steerRate: 3.4,
		wheelbase: 0.26,
		radius: 0.20,
		lidarHeight: 0.31,
	};

	function normalizeAngle( a ) {
		while ( a > Math.PI ) a -= 2 * Math.PI;
		while ( a < -Math.PI ) a += 2 * Math.PI;
		return a;
	}

	function buildNavGrid( plan, buf, T ) {
		if ( ! plan || ! buf || ! plan.W || ! plan.H || ! ( plan.cell > 0 ) ) return null;
		const W = plan.W, H = plan.H, len = W * H;
		if ( buf.byteLength < len ) return null;
		const st = new Uint8Array( buf, 0, len );
		const fz = buf.byteLength >= len + 2 * len ? new Int16Array( buf.slice( len, len + 2 * len ) ) : null;
		const m = Array.isArray( T ) && T.length === 16 ? T : [ 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1 ];
		// World = R2 * Local + t2 -> Local = R2^T * (World - t2) (2D rigid transform + z shift)
		return {
			x0: plan.x0, y0: plan.y0, cell: plan.cell, W, H, st, fz,
			r00: m[ 0 ], r01: m[ 1 ], tx: m[ 3 ],
			r10: m[ 4 ], r11: m[ 5 ], ty: m[ 7 ],
			tz: m[ 11 ],
		};
	}

	function sampleGrid( grids, wx, wy ) {
		let floorZ = null, sawFloor = false;
		for ( let g = 0; g < grids.length; g++ ) {
			const G = grids[ g ];
			if ( ! G || ! ( G.cell > 0 ) ) continue;
			const dx = wx - G.tx, dy = wy - G.ty;
			const lx = G.r00 * dx + G.r10 * dy;
			const ly = G.r01 * dx + G.r11 * dy;
			const ci = Math.floor( ( lx - G.x0 ) / G.cell );
			const cj = Math.floor( ( ly - G.y0 ) / G.cell );
			if ( ci < 0 || ci >= G.W || cj < 0 || cj >= G.H ) continue;
			const idx = cj * G.W + ci;
			const s = G.st[ idx ];
			if ( s === 2 ) return { state: 2, floorZ: G.fz ? G.fz[ idx ] / 100 + G.tz : floorZ };
			if ( s === 1 ) {
				sawFloor = true;
				if ( G.fz && floorZ === null ) floorZ = G.fz[ idx ] / 100 + G.tz;
			}
		}
		return { state: sawFloor ? 1 : 0, floorZ };
	}

	function hitsWall( grids, wx, wy, radius ) {
		if ( ! grids || ! grids.length ) return false;
		const r = radius != null ? radius : DRIVE.radius;
		if ( sampleGrid( grids, wx, wy ).state === 2 ) return true;
		for ( let k = 0; k < 8; k++ ) {
			const a = k * Math.PI / 4;
			if ( sampleGrid( grids, wx + r * Math.cos( a ), wy + r * Math.sin( a ) ).state === 2 ) return true;
		}
		return false;
	}

	function stepDrive( state, input, dt, grids ) {
		const h = Math.min( 0.05, Math.max( 0.001, dt || 0.016 ) );
		const throttle = Math.max( -1, Math.min( 1, input.throttle || 0 ) );
		const steerIn = Math.max( -1, Math.min( 1, input.steer || 0 ) );
		const brake = !! input.brake;

		let v = state.v || 0;
		if ( brake ) {
			if ( Math.abs( v ) <= DRIVE.brake * h ) v = 0;
			else v -= Math.sign( v ) * DRIVE.brake * h;
		} else if ( throttle > 0 ) {
			const acc = v < 0 ? DRIVE.brake : DRIVE.accel;
			v = Math.min( DRIVE.maxFwd, v + throttle * acc * h );
		} else if ( throttle < 0 ) {
			const acc = v > 0 ? DRIVE.brake : DRIVE.accel;
			v = Math.max( DRIVE.maxRev, v + throttle * acc * h );
		} else {
			if ( Math.abs( v ) <= DRIVE.drag * h ) v = 0;
			else v -= Math.sign( v ) * DRIVE.drag * h;
		}

		const targetSteer = steerIn * DRIVE.maxSteer;
		const maxDelta = DRIVE.steerRate * h;
		let steer = state.steer || 0;
		if ( Math.abs( targetSteer - steer ) <= maxDelta ) steer = targetSteer;
		else steer += Math.sign( targetSteer - steer ) * maxDelta;

		// Ackermann turning; allow low-speed responsive yaw so keyboard nudges feel natural
		const omega = Math.abs( v ) > 0.02 ? ( v / DRIVE.wheelbase ) * Math.tan( steer ) : 0;
		let yaw = normalizeAngle( ( state.yaw || 0 ) + omega * h );
		const midYaw = ( state.yaw || 0 ) + omega * h * 0.5;
		const nx = state.x + v * Math.cos( midYaw ) * h;
		const ny = state.y + v * Math.sin( midYaw ) * h;

		let x = state.x, y = state.y, blocked = false;
		if ( ! hitsWall( grids, nx, ny ) ) {
			x = nx; y = ny;
		} else {
			blocked = true;
			const slideFade = Math.pow( 0.65, h / 0.016 );
			if ( ! hitsWall( grids, nx, y ) ) { x = nx; v *= slideFade; }
			else if ( ! hitsWall( grids, x, ny ) ) { y = ny; v *= slideFade; }
			else { v = 0; yaw = state.yaw || 0; }
		}

		const cellInfo = grids && grids.length ? sampleGrid( grids, x, y ) : { state: 0, floorZ: null };
		const z = cellInfo.floorZ !== null ? cellInfo.floorZ : ( state.z != null ? state.z : -0.3 );
		const stepDist = Math.hypot( x - state.x, y - state.y );
		return {
			x, y, z, yaw, v, steer, omega, blocked,
			dist: ( state.dist || 0 ) + stepDist,
		};
	}

	function castLidar2D( grids, wx, wy, floorZ, nRays, maxRange ) {
		const rays = nRays || 180;
		const range = maxRange || 10.0;
		const out = new Float32Array( 3 * rays );
		if ( ! grids || ! grids.length ) return { points: out, count: 0 };
		const cell = grids.find( g => g && g.cell > 0 )?.cell || 0.08;
		const step = Math.min( 0.04, cell * 0.5 ), zHit = ( floorZ != null ? floorZ : -0.3 ) + DRIVE.lidarHeight;
		let count = 0;
		for ( let k = 0; k < rays; k++ ) {
			const a = ( k / rays ) * Math.PI * 2;
			const dx = Math.cos( a ), dy = Math.sin( a );
			for ( let d = 0.28; d <= range; d += step ) {
				const rx = wx + dx * d, ry = wy + dy * d;
				const s = sampleGrid( grids, rx, ry );
				if ( s.state === 2 ) {
					out[ 3 * count ] = rx;
					out[ 3 * count + 1 ] = ry;
					out[ 3 * count + 2 ] = ( s.floorZ !== null ? s.floorZ : ( floorZ != null ? floorZ : -0.3 ) ) + DRIVE.lidarHeight;
					count++;
					break;
				}
			}
		}
		return { points: out, count, fallbackZ: zHit };
	}

	window.UnfoldWorldDrive = {
		DRIVE, normalizeAngle, buildNavGrid, sampleGrid, hitsWall, stepDrive, castLidar2D,
	};

	const C = window.UNFOLD_WORLDS;
	const root = document.querySelector( '[data-ufw-sim]' );
	if ( ! C || ! root || ! window.THREE || ! window.UnfoldQCar ) return;

	const $ = s => root.querySelector( s );
	const status = $( '.ufw-status' ), holder = $( '.ufw-gl' ), inset = $( '.ufw-inset' ), insetCvs = inset.querySelector( 'canvas' );
	const slider = $( '.ufw-slider' ), timeOut = $( '.ufw-time' ), playBtn = $( '.ufw-play' ), drivesEl = $( '.ufw-drives' );
	const hudSpeed = root.querySelector( '[data-hud="speed"]' ), hudTurn = root.querySelector( '[data-hud="turn"]' );
	const narrow = () => window.matchMedia( '(max-width: 640px)' ).matches;
	const say = m => { status.textContent = m; };

	function fileUrl( d, name ) { const u = new URL( d.files, location.href ); u.searchParams.set( 'name', name ); return u.toString(); }
	function get( d, name, type ) {
		return fetch( fileUrl( d, name ), { credentials: 'same-origin', cache: 'no-cache', headers: { 'X-WP-Nonce': C.nonce } } ).then( r => {
			if ( ! r.ok ) throw new Error( name + ' (' + r.status + ')' );
			return type === 'json' ? r.json() : r.arrayBuffer();
		} );
	}
	const fmt = s => { s = Math.max( 0, s ); return Math.floor( s / 60 ) + ':' + String( Math.floor( s % 60 ) ).padStart( 2, '0' ); };
	function lowerBound( arr, v ) { let lo = 0, hi = arr.length - 1; if ( v <= arr[ 0 ] ) return 0; while ( lo < hi ) { const m = ( lo + hi + 1 ) >> 1; if ( arr[ m ] <= v ) lo = m; else hi = m - 1; } return lo; }
	// Height ramp, same family as the recording viewer: teal-blue -> green -> amber -> coral.
	function ramp( u, out, o ) {
		u = Math.max( 0, Math.min( 1, u ) );
		const st = [ [ 0, .16, .42, .62 ], [ .3, .13, .62, .55 ], [ .55, .55, .75, .3 ], [ .78, .95, .66, .2 ], [ 1, .92, .36, .25 ] ];
		let k = 1; while ( k < st.length - 1 && u > st[ k ][ 0 ] ) k++;
		const a = st[ k - 1 ], b = st[ k ], f = ( u - a[ 0 ] ) / ( b[ 0 ] - a[ 0 ] );
		out[ o ] = a[ 1 ] + ( b[ 1 ] - a[ 1 ] ) * f; out[ o + 1 ] = a[ 2 ] + ( b[ 2 ] - a[ 2 ] ) * f; out[ o + 2 ] = a[ 3 ] + ( b[ 3 ] - a[ 3 ] ) * f;
	}

	/* ---------- scene ---------- */
	const renderer = new THREE.WebGLRenderer( { antialias: true, alpha: true } );
	renderer.setPixelRatio( Math.min( window.devicePixelRatio || 1, 2 ) );
	renderer.outputEncoding = THREE.sRGBEncoding;
	renderer.localClippingEnabled = true;
	holder.appendChild( renderer.domElement );
	const scene = new THREE.Scene();
	const camera = new THREE.PerspectiveCamera( 60, 16 / 9, 0.05, 500 );
	const hemi = new THREE.HemisphereLight( 0xffffff, 0x334455, 0.9 ); scene.add( hemi );
	const sun = new THREE.DirectionalLight( 0xffffff, 0.9 ); sun.position.set( 3, 8, 4 ); scene.add( sun );
	// Clean look lighting: cool sky light from above, almost none from below, a soft key light,
	// and a dark vertical gradient behind everything.
	const LIGHT = {
		normal: { sky: 0xffffff, ground: 0x334455, hemi: 0.9, sun: 0.9 },
		clean: { sky: 0xC8D6E8, ground: 0x0A0C10, hemi: 1.15, sun: 0.35 },
	};
	const CLEAN_SKY = ( () => {
		const c = document.createElement( 'canvas' ); c.width = 2; c.height = 256;
		const x = c.getContext( '2d' ), gr = x.createLinearGradient( 0, 0, 0, 256 );
		gr.addColorStop( 0, '#07080B' ); gr.addColorStop( 0.55, '#14171D' ); gr.addColorStop( 1, '#232830' );
		x.fillStyle = gr; x.fillRect( 0, 0, 2, 256 );
		const t = new THREE.CanvasTexture( c ); t.encoding = THREE.sRGBEncoding; return t;
	} )();
	const controls = new THREE.OrbitControls( camera, renderer.domElement );
	controls.enableDamping = true; controls.dampingFactor = 0.1; controls.enabled = false;

	// World (x fwd, y left, z up) -> three (x, y up, z = -y)
	const B = new THREE.Matrix4().set( 1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1 );
	const car = UnfoldQCar.model(); scene.add( car );
	const carGlow = new THREE.Mesh( new THREE.RingGeometry( 0.32, 0.42, 48 ), new THREE.MeshBasicMaterial( { color: 0x12B39C, transparent: true, opacity: 0.55, side: THREE.DoubleSide } ) );
	carGlow.rotation.x = -Math.PI / 2; car.add( carGlow ); carGlow.position.y = 0.01;

	// merged: all recordings on one timeline, in recording order ("All"); otherwise one recording alone.
	let merged = true;
	const durOf = d => ( d.path && d.path.t && d.path.t.length ) ? d.path.t[ d.path.t.length - 1 ] : 0;
	const offsetOf = d => drives.slice( 0, drives.indexOf( d ) ).reduce( ( s, x ) => s + durOf( x ), 0 );
	const totalDur = () => drives.reduce( ( s, x ) => s + durOf( x ), 0 );
	let drives = [], mergedWorld = null, active = null, t = 0, duration = 1, playing = false, speed = 1, view = 'chase', last = 0, mode = 'points';
	let simMode = 'replay', driveState = null, driveSpawn = null, lastDriveTrailPt = null, driveTrailCount = 0;
	const MAX_DRIVE_TRAIL = 4000;
	const driveTrailBuf = new Float32Array( 3 * MAX_DRIVE_TRAIL );
	const driveTrailGeo = new THREE.BufferGeometry();
	driveTrailGeo.setAttribute( 'position', new THREE.BufferAttribute( driveTrailBuf, 3 ) );
	driveTrailGeo.setDrawRange( 0, 0 );
	const driveTrailLine = new THREE.Line( driveTrailGeo, new THREE.LineBasicMaterial( { color: 0x12B39C } ) );
	driveTrailLine.frustumCulled = false; driveTrailLine.visible = false;
	scene.add( driveTrailLine );
	const drivePadEl = $( '.ufw-drivepad' ), resetBtn = root.querySelector( '[data-drive-reset]' ), stageEl = $( '.ufw-stage' );
	const heldKeys = new Set(), heldPads = new Set();
	const prevCarPos = new THREE.Vector3();
	const CLEAN_BG = new THREE.Color( 0x15171B );
	const CLEAN_FOG = new THREE.Fog( 0x1A1E24, 10, 40 );
	const layers = { ceiling: false, scan: true, camera: true };
	const camPos = new THREE.Vector3( -3, 2, 0 ), camLook = new THREE.Vector3();

	function activeNavGrids() {
		const alone = active && active.placement === 'unaligned';
		if ( ! alone && merged && mergedWorld && mergedWorld.navGrid ) return [ mergedWorld.navGrid ];
		if ( alone && active.navGrid ) return [ active.navGrid ];
		return drives.filter( d => d.placement !== 'unaligned' && d.navGrid ).map( d => d.navGrid );
	}

	function worldPoseAt( d, s ) {
		const p = pose( d, s ), gz = groundAt( d, p.i ), T = d.T;
		return {
			x: T[ 0 ] * p.x + T[ 1 ] * p.y + T[ 2 ] * gz + T[ 3 ],
			y: T[ 4 ] * p.x + T[ 5 ] * p.y + T[ 6 ] * gz + T[ 7 ],
			z: T[ 8 ] * p.x + T[ 9 ] * p.y + T[ 10 ] * gz + T[ 11 ],
			yaw: normalizeAngle( p.yaw + Math.atan2( T[ 4 ], T[ 0 ] ) ),
		};
	}

	function pushDriveTrail( x, y, z ) {
		if ( driveTrailCount >= MAX_DRIVE_TRAIL ) return;
		if ( lastDriveTrailPt && Math.hypot( x - lastDriveTrailPt[ 0 ], y - lastDriveTrailPt[ 1 ] ) < 0.14 ) return;
		driveTrailBuf[ 3 * driveTrailCount ] = x;
		driveTrailBuf[ 3 * driveTrailCount + 1 ] = z + 0.025;
		driveTrailBuf[ 3 * driveTrailCount + 2 ] = -y;
		driveTrailCount++;
		lastDriveTrailPt = [ x, y ];
		driveTrailGeo.attributes.position.needsUpdate = true;
		driveTrailGeo.setDrawRange( 0, driveTrailCount );
	}

	function syncDriveFrame() {
		if ( ! driveState ) return;
		prevCarPos.copy( car.position );
		car.position.set( driveState.x, driveState.z, -driveState.y );
		car.rotation.set( 0, driveState.yaw, 0 );
		if ( view === 'free' ) {
			const dx = car.position.x - prevCarPos.x, dy = car.position.y - prevCarPos.y, dz = car.position.z - prevCarPos.z;
			camera.position.x += dx; camera.position.y += dy; camera.position.z += dz;
			controls.target.x += dx; controls.target.y += dy; controls.target.z += dz;
		}
		hudSpeed.textContent = Math.abs( driveState.v ).toFixed( 2 ) + ' m/s' + ( driveState.v < -0.05 ? ' R' : '' );
		if ( driveState.blocked ) {
			hudTurn.textContent = 'Blocked (wall)';
			hudTurn.style.color = '#FCA5A5';
		} else {
			hudTurn.textContent = ( ( driveState.omega || 0 ) * 180 / Math.PI ).toFixed( 0 ) + ' °/s turn';
			hudTurn.style.color = '';
		}
		pushDriveTrail( driveState.x, driveState.y, driveState.z );
		if ( scanObj && layers.scan ) {
			const res = castLidar2D( activeNavGrids(), driveState.x, driveState.y, driveState.z, 180, 10.0 );
			const geo = scanObj.geometry, P = geo.attributes.position.array, m = Math.min( res.count, Math.floor( P.length / 3 ) );
			for ( let k = 0; k < m * 3; k++ ) P[ k ] = res.points[ k ];
			geo.attributes.position.needsUpdate = true;
			geo.setDrawRange( 0, m );
			scanObj.matrix.copy( B );
			scanObj.matrixWorldNeedsUpdate = true;
		}
	}

	function spawnDrive( d, s ) {
		const wp = worldPoseAt( d, s || 0 );
		driveSpawn = { x: wp.x, y: wp.y, z: wp.z, yaw: wp.yaw, v: 0, steer: 0, omega: 0, dist: 0 };
		driveState = Object.assign( {}, driveSpawn );
		driveTrailCount = 0; lastDriveTrailPt = null;
		driveTrailGeo.setDrawRange( 0, 0 );
		car.position.set( driveState.x, driveState.z, -driveState.y );
		prevCarPos.copy( car.position );
		syncDriveFrame();
		placeCamera( true );
	}

	function resetDrive() {
		if ( ! driveSpawn ) return;
		driveState = Object.assign( {}, driveSpawn );
		driveTrailCount = 0; lastDriveTrailPt = null;
		driveTrailGeo.setDrawRange( 0, 0 );
		car.position.set( driveState.x, driveState.z, -driveState.y );
		prevCarPos.copy( car.position );
		syncDriveFrame();
		placeCamera( true );
		draw();
	}

	function readDriveInput() {
		const fwd = heldKeys.has( 'KeyW' ) || heldKeys.has( 'ArrowUp' ) || heldPads.has( 'fwd' );
		const rev = heldKeys.has( 'KeyS' ) || heldKeys.has( 'ArrowDown' ) || heldPads.has( 'rev' );
		const left = heldKeys.has( 'KeyA' ) || heldKeys.has( 'ArrowLeft' ) || heldPads.has( 'left' );
		const right = heldKeys.has( 'KeyD' ) || heldKeys.has( 'ArrowRight' ) || heldPads.has( 'right' );
		const brake = heldKeys.has( 'Space' ) || heldPads.has( 'brake' );
		if ( drivePadEl ) {
			const map = { fwd, rev, left, right, brake };
			drivePadEl.querySelectorAll( '[data-pad]' ).forEach( b => b.classList.toggle( 'is-active', !! map[ b.dataset.pad ] ) );
		}
		return {
			throttle: ( fwd ? 1 : 0 ) - ( rev ? 1 : 0 ),
			steer: ( left ? 1 : 0 ) - ( right ? 1 : 0 ),
			brake,
		};
	}

	function setSimMode( nextMode ) {
		if ( nextMode === simMode ) return;
		simMode = nextMode;
		const isDrive = simMode === 'drive';
		root.classList.toggle( 'is-drive', isDrive );
		root.querySelectorAll( '[data-sim-mode]' ).forEach( b => b.setAttribute( 'aria-pressed', b.dataset.simMode === simMode ? 'true' : 'false' ) );
		if ( drivePadEl ) drivePadEl.hidden = ! isDrive;
		if ( resetBtn ) resetBtn.hidden = ! isDrive;
		if ( isDrive ) {
			setPlaying( false );
			inset.hidden = true;
			if ( view === 'free' ) setView( 'chase' );
			if ( active ) spawnDrive( active, t );
			if ( ! activeNavGrids().length ) say( 'No floor plan for this recording — wall collision and live LiDAR are off.' );
			if ( stageEl ) stageEl.focus();
			last = performance.now();
			draw();
		} else {
			heldKeys.clear(); heldPads.clear();
			hudTurn.style.color = '';
			readDriveInput();
			shownFrame = shownScan = -1;
			if ( active ) activate( active );
		}
	}

	function matrixFor( d ) {
		const T = d.T, M = new THREE.Matrix4().set( T[ 0 ], T[ 1 ], T[ 2 ], T[ 3 ], T[ 4 ], T[ 5 ], T[ 6 ], T[ 7 ], T[ 8 ], T[ 9 ], T[ 10 ], T[ 11 ], T[ 12 ], T[ 13 ], T[ 14 ], T[ 15 ] );
		return new THREE.Matrix4().multiplyMatrices( B, M );
	}
	function pointsObject( pos, col, size, M ) {
		const g = new THREE.BufferGeometry();
		g.setAttribute( 'position', new THREE.BufferAttribute( pos, 3 ) );
		if ( col ) g.setAttribute( 'color', new THREE.BufferAttribute( col, 3 ) );
		const m = new THREE.PointsMaterial( { size, sizeAttenuation: false, vertexColors: !! col, color: col ? 0xffffff : 0x5EEAD4, transparent: ! col, opacity: col ? 1 : 0.95, depthWrite: !! col } );
		const p = new THREE.Points( g, m ); p.matrixAutoUpdate = false; p.matrix.copy( M ); p.matrixWorldNeedsUpdate = true; p.frustumCulled = false;
		return p;
	}

	function buildMap( d, buf ) {
		const n = Math.floor( buf.byteLength / 8 ), x = new Int16Array( buf, 0, n ), y = new Int16Array( buf, 2 * n, n ), z = new Int16Array( buf, 4 * n, n );
		const floor = d.meta.floor_z != null ? d.meta.floor_z : -0.3, cut = floor + ( d.meta.ceiling_cut_m || 1.9 );
		let nc = 0; for ( let i = 0; i < n; i++ ) if ( z[ i ] / 100 > cut ) nc++;
		const rgb = d.rgbBuf && d.rgbBuf.byteLength === 4 * n ? new Uint8Array( d.rgbBuf ) : null;
		const part = m => ( { p: new Float32Array( 3 * m ), c: new Float32Array( 3 * m ), r: rgb ? new Float32Array( 3 * m ) : null, k: 0 } );
		const lo = part( n - nc ), hi = part( nc );
		for ( let i = 0; i < n; i++ ) {
			const zz = z[ i ] / 100, s = zz > cut ? hi : lo, o = 3 * s.k++;
			s.p[ o ] = x[ i ] / 100; s.p[ o + 1 ] = y[ i ] / 100; s.p[ o + 2 ] = zz;
			ramp( ( zz - floor ) / 2.6, s.c, o );
			if ( rgb ) {
				// camera colour (map_rgb.bin: r[n], g[n], b[n], seen[n]); points the camera never saw stay grey
				if ( rgb[ 3 * n + i ] ) { s.r[ o ] = rgb[ i ] / 255; s.r[ o + 1 ] = rgb[ n + i ] / 255; s.r[ o + 2 ] = rgb[ 2 * n + i ] / 255; }
				else { s.r[ o ] = s.r[ o + 1 ] = s.r[ o + 2 ] = 0.42; }
			}
		}
		const M = matrixFor( d ), size = ( narrow() ? 1.6 : 2 ) * Math.min( window.devicePixelRatio || 1, 2 ); // pixels
		d.mapLo = pointsObject( lo.p, lo.c, size, M ); d.mapHi = pointsObject( hi.p, hi.c, size, M );
		d.mapHi.visible = layers.ceiling;
		scene.add( d.mapLo, d.mapHi );
		if ( rgb ) {
			// same positions, camera colours
			const twin = ( src, col ) => { const g = new THREE.BufferGeometry(); g.setAttribute( 'position', src.geometry.attributes.position ); g.setAttribute( 'color', new THREE.BufferAttribute( col, 3 ) ); const o = new THREE.Points( g, src.material.clone() ); o.matrixAutoUpdate = false; o.matrix.copy( M ); o.matrixWorldNeedsUpdate = true; o.frustumCulled = false; o.visible = false; return o; };
			d.camLo = twin( d.mapLo, lo.r ); d.camHi = twin( d.mapHi, hi.r );
			scene.add( d.camLo, d.camHi );
		}
		d.hasMesh = !! d.meshBuf;
		d.clean = d.meshBuf ? buildSolid( d, M ) : d.planBuf ? buildClean( d.plan, d.planBuf, M ) : new THREE.Group();
		d.clean.visible = false;
		scene.add( d.clean );
		// Release raw downloaded buffers once GPU geometries and navGrid have been built.
		d.meshBuf = null; d.planBuf = null; d.rgbBuf = null;
	}

	/**
	 * Clean model from plan.bin (made by plan_session.py by tracing every laser ray): wall cells
	 * become blocks WALL_H tall (cut low so the inside stays visible), floor cells become tiles, both
	 * at the local floor height. Neighbouring cells in a row are merged into one block.
	 */
	/**
	 * Solid model from mesh.bin (made by mesh_session.py): a skin of triangles wrapped around the
	 * map points, coloured from the camera. Above the ceiling cut it is clipped away (unless the
	 * Ceiling layer is on) so the inside stays visible from above.
	 */
	function buildSolid( d, M ) {
		const { nv, nt } = d.mesh, buf = d.meshBuf;
		const hasAo = !! d.mesh.ao;
		const idxOffset = Math.ceil( ( hasAo ? 10 : 9 ) * nv / 4 ) * 4;
		if ( ! nv || ! nt || buf.byteLength < idxOffset + 12 * nt ) return new THREE.Group();
		const p16 = new Int16Array( buf, 0, 3 * nv );
		const ao8 = hasAo ? new Uint8Array( buf, 9 * nv, nv ) : null;
		const idx = new Uint32Array( buf, idxOffset, 3 * nt );
		const pos = new Float32Array( 3 * nv ), col = new Float32Array( 3 * nv );
		for ( let i = 0; i < 3 * nv; i++ ) pos[ i ] = p16[ i ] / 100;
		const g = new THREE.BufferGeometry();
		g.setAttribute( 'position', new THREE.BufferAttribute( pos, 3 ) );
		g.setIndex( new THREE.BufferAttribute( idx, 1 ) );
		g.computeVertexNormals();
		// Light the surface as if it were smoother than it is: average each corner's normal with its
		// neighbours a few times. The shape stays the same, small bumps stop catching the light.
		{
			const N = g.attributes.normal.array, T = new Float32Array( 3 * nv );
			for ( let it = 0; it < 6; it++ ) {
				T.set( N );
				for ( let f = 0; f < 3 * nt; f += 3 ) {
					const a = 3 * idx[ f ], b = 3 * idx[ f + 1 ], c = 3 * idx[ f + 2 ];
					for ( let k = 0; k < 3; k++ ) { const s = N[ a + k ] + N[ b + k ] + N[ c + k ]; T[ a + k ] += s; T[ b + k ] += s; T[ c + k ] += s; }
				}
				for ( let i = 0; i < 3 * nv; i += 3 ) { const l = Math.hypot( T[ i ], T[ i + 1 ], T[ i + 2 ] ) || 1; N[ i ] = T[ i ] / l; N[ i + 1 ] = T[ i + 1 ] / l; N[ i + 2 ] = T[ i + 2 ] / l; }
			}
		}
		const floor = d.meta.floor_z != null ? d.meta.floor_z : -0.3, cut = floor + ( d.meta.ceiling_cut_m || 1.9 );
		// One quiet palette instead of camera colours: ground dark, everything standing up light grey,
		// darker in corners (baked ambient occlusion) and near the ground.
		const nrm = g.attributes.normal.array;
		for ( let i = 0; i < nv; i++ ) {
			const up = Math.abs( nrm[ 3 * i + 2 ] ), h = pos[ 3 * i + 2 ] - floor, a = ao8 ? 0.35 + 0.65 * ao8[ i ] / 255 : 1;
			const ground = up > 0.8 && h < 0.3;
			const v = ( ground ? 0.022 : 0.2 * ( 0.65 + 0.35 * Math.min( 1, Math.max( 0, h / 1.4 ) ) ) ) * a;
			col[ 3 * i ] = v * 0.9; col[ 3 * i + 1 ] = v * 0.95; col[ 3 * i + 2 ] = v;
		}
		g.setAttribute( 'color', new THREE.BufferAttribute( col, 3 ) );
		d.cutY = new THREE.Vector3( 0, 0, cut ).applyMatrix4( M ).y;
		d.cutPlane = new THREE.Plane( new THREE.Vector3( 0, -1, 0 ), d.cutY );
		const mat = new THREE.MeshStandardMaterial( { vertexColors: true, roughness: 0.85, metalness: 0, side: THREE.DoubleSide, clippingPlanes: [ d.cutPlane ] } );
		// rim light: edges that turn away from the viewer glow faintly, so shapes read against the dark
		mat.onBeforeCompile = sh => {
			sh.fragmentShader = sh.fragmentShader.replace( '#include <dithering_fragment>',
				'float rim = 1.0 - abs( dot( normal, normalize( vViewPosition ) ) );\n' +
				'gl_FragColor.rgb += vec3( 0.55, 0.68, 0.85 ) * pow( rim, 4.0 ) * 0.12;\n#include <dithering_fragment>' );
		};
		const m = new THREE.Mesh( g, mat ); m.matrixAutoUpdate = false; m.matrix.copy( M ); m.matrixWorldNeedsUpdate = true; m.frustumCulled = false;
		const grp = new THREE.Group(); grp.add( m ); grp.visible = false;
		return grp;
	}

	const WALL_H = 1.1;
	function buildClean( plan, buf, M ) {
		const { W, H, cell, x0, y0 } = plan;
		if ( ! W || ! H || buf.byteLength < W * H ) return new THREE.Group();
		const st = new Uint8Array( buf, 0, W * H ), fz = buf.byteLength >= 3 * W * H ? new Int16Array( buf.slice( W * H, W * H + 2 * W * H ) ) : new Int16Array( W * H );
		const P = [], N = [], WC = [], F = [], FN = [];
		const quad = ( A, Nn, a, b, c2, d2, nx, ny, nz ) => { A.push( ...a, ...b, ...c2, ...a, ...c2, ...d2 ); for ( let k = 0; k < 6; k++ ) Nn.push( nx, ny, nz ); if ( A === P ) for ( let k = 0; k < 6; k++ ) WC.push( ...( nz > 0 ? [ .16, .2, .25 ] : [ .66, .71, .76 ] ) ); };
		function box( xa, xb, ya, yb, za, zb ) {
			quad( P, N, [ xa, ya, zb ], [ xb, ya, zb ], [ xb, yb, zb ], [ xa, yb, zb ], 0, 0, 1 );
			quad( P, N, [ xa, ya, za ], [ xa, ya, zb ], [ xa, yb, zb ], [ xa, yb, za ], -1, 0, 0 );
			quad( P, N, [ xb, ya, za ], [ xb, yb, za ], [ xb, yb, zb ], [ xb, ya, zb ], 1, 0, 0 );
			quad( P, N, [ xa, ya, za ], [ xb, ya, za ], [ xb, ya, zb ], [ xa, ya, zb ], 0, -1, 0 );
			quad( P, N, [ xa, yb, za ], [ xa, yb, zb ], [ xb, yb, zb ], [ xb, yb, za ], 0, 1, 0 );
		}
		const cx = i => x0 + i * cell, cy = j => y0 + j * cell;
		for ( let j = 0; j < H; j++ ) {
			let i = 0;
			while ( i < W ) {
				const kind = st[ j * W + i ];
				if ( ! kind ) { i++; continue; }
				let e = i, sum = fz[ j * W + i ], lo = sum;
				while ( e + 1 < W && st[ j * W + e + 1 ] === kind && Math.abs( fz[ j * W + e + 1 ] - fz[ j * W + i ] ) < 4 ) { e++; sum += fz[ j * W + e ]; lo = Math.min( lo, fz[ j * W + e ] ); }
				const f = sum / ( e - i + 1 ) / 100;
				if ( kind === 2 ) box( cx( i ), cx( e + 1 ), cy( j ), cy( j + 1 ), lo / 100, f + WALL_H );
				else quad( F, FN, [ cx( i ), cy( j ), f ], [ cx( e + 1 ), cy( j ), f ], [ cx( e + 1 ), cy( j + 1 ), f ], [ cx( i ), cy( j + 1 ), f ], 0, 0, 1 );
				i = e + 1;
			}
		}
		const mesh = ( pos, nor, mat, col ) => {
			const g = new THREE.BufferGeometry();
			g.setAttribute( 'position', new THREE.BufferAttribute( new Float32Array( pos ), 3 ) );
			g.setAttribute( 'normal', new THREE.BufferAttribute( new Float32Array( nor ), 3 ) );
			if ( col ) g.setAttribute( 'color', new THREE.BufferAttribute( new Float32Array( col ), 3 ) );
			const m = new THREE.Mesh( g, mat ); m.matrixAutoUpdate = false; m.matrix.copy( M ); m.matrixWorldNeedsUpdate = true; m.frustumCulled = false;
			return m;
		};
		const grp = new THREE.Group();
		grp.add( mesh( F, FN, new THREE.MeshStandardMaterial( { color: 0xFFFFFF, roughness: 1, metalness: 0, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 } ) ) );
		grp.add( mesh( P, N, new THREE.MeshStandardMaterial( { color: 0xFFFFFF, vertexColors: true, roughness: .85, metalness: 0, side: THREE.DoubleSide } ), WC ) );
		grp.visible = false;
		return grp;
	}
	function buildTrail( d ) {
		const P = d.path, n = P.t.length, pos = new Float32Array( 3 * n );
		for ( let i = 0; i < n; i++ ) { pos[ 3 * i ] = P.x[ i ]; pos[ 3 * i + 1 ] = P.y[ i ]; pos[ 3 * i + 2 ] = groundAt( d, i ) + 0.02; }
		const g = new THREE.BufferGeometry(); g.setAttribute( 'position', new THREE.BufferAttribute( pos, 3 ) );
		const all = new THREE.Line( g, new THREE.LineBasicMaterial( { color: 0x5EEAD4, transparent: true, opacity: 0.25 } ) );
		const done = new THREE.Line( g.clone(), new THREE.LineBasicMaterial( { color: 0x12B39C } ) );
		[ all, done ].forEach( l => { l.matrixAutoUpdate = false; l.matrix.copy( matrixFor( d ) ); l.matrixWorldNeedsUpdate = true; l.frustumCulled = false; scene.add( l ); } );
		d.trailDone = done; d.trailAll = all;
	}

	/* ---------- chunks (frames, scans) ---------- */
	function chunkLoader( d, prefix, list ) {
		const cache = new Map();
		return function ( c ) {
			if ( c < 0 || c >= list.length ) return null;
			if ( ! cache.has( c ) ) {
				cache.set( c, get( d, list[ c ] ).catch( () => { cache.delete( c ); return null; } ) );
				if ( cache.size > 6 ) cache.delete( cache.keys().next().value );
			}
			return cache.get( c );
		};
	}
	const images = new Map();
	let shownFrame = -1, shownScan = -1, scanObj = null;
	function showFrame( d, i ) {
		if ( ! d.frames || i === shownFrame || ! layers.camera ) return;
		const F = d.frames, c = F.c[ i ], p = d.frameChunk( c );
		d.frameChunk( c + 1 ); // prefetch
		if ( ! p ) return;
		const want = i; shownFrame = i;
		const key = d.id + ':' + i;
		const draw = bmp => { if ( shownFrame !== want ) return; const g = insetCvs.getContext( '2d' ); if ( insetCvs.width !== bmp.width ) { insetCvs.width = bmp.width; insetCvs.height = bmp.height; } g.drawImage( bmp, 0, 0 ); };
		if ( images.has( key ) ) { draw( images.get( key ) ); return; }
		p.then( buf => {
			if ( ! buf ) return;
			return createImageBitmap( new Blob( [ new Uint8Array( buf, F.o[ i ], F.s[ i ] ) ], { type: 'image/jpeg' } ) ).then( bmp => {
				images.set( key, bmp ); if ( images.size > 60 ) { const k = images.keys().next().value; images.get( k ).close && images.get( k ).close(); images.delete( k ); }
				draw( bmp );
			} );
		} ).catch( () => {} );
	}
	function showScan( d, i ) {
		if ( ! d.scans || i === shownScan ) return;
		const S = d.scans, c = S.c[ i ], p = d.scanChunk( c );
		d.scanChunk( c + 1 );
		if ( ! p ) return;
		const want = i; shownScan = i;
		p.then( buf => {
			if ( ! buf || shownScan !== want ) return;
			const n = S.n[ i ], o = S.o[ i ];
			if ( ! n || o < 0 || o + 6 * n > buf.byteLength ) return;
			const aligned = o % 2 === 0, viewBuf = aligned ? buf : buf.slice( o, o + 6 * n ), base = aligned ? o : 0;
			const x = new Int16Array( viewBuf, base, n ), y = new Int16Array( viewBuf, base + 2 * n, n ), z = new Int16Array( viewBuf, base + 4 * n, n );
			const geo = scanObj.geometry, P = geo.attributes.position.array, m = Math.min( n, Math.floor( P.length / 3 ) );
			for ( let k = 0; k < m; k++ ) { P[ 3 * k ] = x[ k ] / 100; P[ 3 * k + 1 ] = y[ k ] / 100; P[ 3 * k + 2 ] = z[ k ] / 100; }
			geo.attributes.position.needsUpdate = true; geo.setDrawRange( 0, m );
			scanObj.matrix.copy( matrixFor( d ) ); scanObj.matrixWorldNeedsUpdate = true;
		} ).catch( () => {} );
	}

	/* Floor under the car: the LiDAR sits a fixed height above it (measured by plan_session.py). */
	function groundAt( d, i ) {
		const h = d.meta.lidar_height_m;
		return h ? d.path.z[ i ] - h : ( d.meta.floor_z != null ? d.meta.floor_z : -0.3 );
	}

	/* ---------- pose at time ---------- */
	const tmp = new THREE.Vector3();
	function pose( d, s ) {
		const P = d.path;
		if ( ! P || ! P.t || ! P.t.length ) return { x: 0, y: 0, z: 0, yaw: 0, i: 0, v: 0, w: 0 };
		if ( P.t.length < 2 ) return { x: P.x[ 0 ], y: P.y[ 0 ], yaw: P.yaw[ 0 ], i: 0, v: 0, w: 0 };
		const i = Math.min( P.t.length - 2, lowerBound( P.t, s ) ), f = Math.max( 0, Math.min( 1, ( s - P.t[ i ] ) / ( ( P.t[ i + 1 ] - P.t[ i ] ) || 1 ) ) );
		let dy = P.yaw[ i + 1 ] - P.yaw[ i ]; if ( dy > Math.PI ) dy -= 2 * Math.PI; if ( dy < -Math.PI ) dy += 2 * Math.PI;
		const j = Math.max( 0, i - 5 ), k = Math.min( P.t.length - 1, i + 5 ), dt = ( P.t[ k ] - P.t[ j ] ) || 1;
		let dyw = P.yaw[ k ] - P.yaw[ j ]; while ( dyw > Math.PI ) dyw -= 2 * Math.PI; while ( dyw < -Math.PI ) dyw += 2 * Math.PI;
		return { x: P.x[ i ] + ( P.x[ i + 1 ] - P.x[ i ] ) * f, y: P.y[ i ] + ( P.y[ i + 1 ] - P.y[ i ] ) * f, yaw: P.yaw[ i ] + dy * f, i,
			v: Math.hypot( P.x[ k ] - P.x[ j ], P.y[ k ] - P.y[ j ] ) / dt, w: dyw / dt };
	}

	function update() {
		const d = active; if ( ! d ) return;
		const p = pose( d, t );
		tmp.set( p.x, p.y, groundAt( d, p.i ) ).applyMatrix4( matrixFor( d ) );
		car.position.copy( tmp );
		car.rotation.set( 0, p.yaw + Math.atan2( d.T[ 4 ], d.T[ 0 ] ), 0 );
		d.trailDone.geometry.setDrawRange( 0, p.i + 1 );
		hudSpeed.textContent = p.v.toFixed( 2 ) + ' m/s';
		hudTurn.textContent = ( p.w * 180 / Math.PI ).toFixed( 0 ) + ' °/s turn';
		if ( d.frames && layers.camera ) showFrame( d, lowerBound( d.frames.t, t ) );
		if ( d.scans && layers.scan ) showScan( d, lowerBound( d.scans.t, t ) );
		const g = merged ? offsetOf( d ) + t : t, all = merged ? totalDur() : duration;
		slider.value = g.toFixed( 2 ); timeOut.textContent = fmt( g ) + ' / ' + fmt( all );
	}

	/* ---------- views ---------- */
	const fwd = new THREE.Vector3(), up = new THREE.Vector3( 0, 1, 0 ), camWant = new THREE.Vector3(), camLookTarget = new THREE.Vector3();
	function placeCamera( snap ) {
		fwd.set( Math.cos( car.rotation.y ), 0, -Math.sin( car.rotation.y ) );
		const c = car.position, want = camWant, look = camLookTarget;
		if ( view === 'chase' ) { want.copy( c ).addScaledVector( fwd, -2.4 ).addScaledVector( up, 1.25 ); look.copy( c ).addScaledVector( fwd, 1.6 ).addScaledVector( up, 0.25 ); camera.fov = 60; }
		else if ( view === 'top' ) { want.copy( c ).addScaledVector( up, 16 ).addScaledVector( fwd, -0.01 ); look.copy( c ); camera.fov = 50; }
		else if ( view === 'driver' ) { want.copy( c ).addScaledVector( up, 0.22 ).addScaledVector( fwd, 0.22 ); look.copy( want ).addScaledVector( fwd, 5 ); camera.fov = 75; }
		else return;
		const k = snap ? 1 : view === 'driver' ? 0.5 : 0.12;
		camPos.lerp( want, k ); camLook.lerp( look, k );
		camera.position.copy( camPos ); camera.lookAt( camLook ); camera.updateProjectionMatrix();
		car.visible = view !== 'driver';
	}
	function setView( v ) {
		view = v;
		root.querySelectorAll( '[data-view]' ).forEach( b => b.setAttribute( 'aria-pressed', b.dataset.view === v ? 'true' : 'false' ) );
		controls.enabled = v === 'free';
		car.visible = v !== 'driver';
		if ( v === 'free' ) { controls.target.copy( car.position ); camera.fov = 60; camera.updateProjectionMatrix(); controls.update(); }
		else placeCamera( true );
	}

	function size() {
		const w = holder.clientWidth, h = holder.clientHeight; if ( ! w || ! h ) return;
		renderer.setSize( w, h, false ); camera.aspect = w / h; camera.updateProjectionMatrix();
	}

	function setPlaying( p ) {
		playing = p;
		if ( p && t >= duration - 0.05 ) {
			if ( merged && drives.length > 1 && drives.indexOf( active ) === drives.length - 1 ) { t = 0; activate( drives[ 0 ] ); }
			else if ( ! merged || drives.length === 1 ) t = 0;
		}
		playBtn.classList.toggle( 'is-playing', p ); playBtn.setAttribute( 'aria-label', p ? 'Pause' : 'Play' );
		last = performance.now();
	}

	function loop( now ) {
		requestAnimationFrame( loop );
		if ( ! active || document.hidden || ! holder.clientWidth || ! holder.clientHeight ) { last = now; return; }
		const dt = Math.min( 0.05, Math.max( 0.001, ( now - last ) / 1000 ) );
		if ( simMode === 'drive' && driveState ) {
			driveState = stepDrive( driveState, readDriveInput(), dt, activeNavGrids() );
			syncDriveFrame();
		} else if ( playing ) {
			t += Math.min( 0.1, ( now - last ) / 1000 ) * speed;
			if ( t >= duration ) {
				// "All": carry on with the next recording (in recording order) as if it were one drive
				const next = merged ? drives[ drives.indexOf( active ) + 1 ] : null;
				if ( next ) { t = 0; activate( next ); } else { t = duration; setPlaying( false ); }
			}
			update();
		}
		last = now;
		if ( view === 'free' ) controls.update(); else placeCamera( false );
		draw();
	}

	/* Points, Clean, or both side by side (same camera, two viewports). */
	function show( m ) {
		// A recording not placed in the world yet is shown alone (it would sit on top of the others).
		const alone = active && active.placement === 'unaligned';
		const useMerged = !! ( mergedWorld && mergedWorld.mapLo && merged && ! alone );
		const applyVis = ( obj, on ) => {
			if ( ! obj || ! obj.mapLo ) return;
			const pts = m === 'points' || ( m === 'camera' && ! obj.camLo );
			obj.mapLo.visible = on && pts;
			obj.mapHi.visible = on && pts && layers.ceiling;
			obj.clean.visible = on && m === 'clean';
			if ( obj.cutPlane ) obj.cutPlane.constant = layers.ceiling ? 1e6 : obj.cutY;
			if ( obj.camLo ) { obj.camLo.visible = on && m === 'camera'; obj.camHi.visible = on && m === 'camera' && layers.ceiling; }
		};
		if ( mergedWorld ) applyVis( mergedWorld, useMerged );
		drives.forEach( d => {
			const on = useMerged ? false : ( alone ? d === active : d.placement !== 'unaligned' );
			applyVis( d, on );
			d.trailAll.visible = d.trailDone.visible = simMode !== 'drive' && d === active;
		} );
		driveTrailLine.visible = simMode === 'drive';
		const solid = m === 'clean' && ( ( mergedWorld && mergedWorld.hasMesh ) || drives.some( d => d.hasMesh ) ), L = solid ? LIGHT.clean : LIGHT.normal;
		scene.background = solid ? CLEAN_SKY : m === 'clean' ? CLEAN_BG : null;
		scene.fog = solid ? CLEAN_FOG : null;
		hemi.color.set( L.sky ); hemi.groundColor.set( L.ground ); hemi.intensity = L.hemi; sun.intensity = L.sun;
		if ( scanObj ) { scanObj.material.color.set( 0x5EEAD4 ); scanObj.material.opacity = m === 'clean' ? 0.35 : 0.95; }
	}
	function draw() {
		const w = holder.clientWidth, h = holder.clientHeight;
		if ( ! w || ! h ) return;
		if ( mode !== 'split' ) { show( mode ); renderer.render( scene, camera ); return; }
		const half = Math.floor( w / 2 ), rightW = w - half;
		renderer.setScissorTest( true );
		[ [ 'points', 0, half ], [ 'clean', half, rightW ] ].forEach( ( [ m, x0, vw ] ) => {
			camera.aspect = Math.max( 1, vw ) / h; camera.updateProjectionMatrix();
			show( m ); renderer.setViewport( x0, 0, vw, h ); renderer.setScissor( x0, 0, vw, h ); renderer.render( scene, camera );
		} );
		renderer.setScissorTest( false ); renderer.setViewport( 0, 0, w, h );
		camera.aspect = w / h; camera.updateProjectionMatrix();
	}
	function setMode( m ) {
		mode = m;
		root.querySelectorAll( '[data-mode]' ).forEach( b => b.setAttribute( 'aria-pressed', b.dataset.mode === m ? 'true' : 'false' ) );
		root.querySelector( '.ufw-stage' ).classList.toggle( 'is-clean', m === 'clean' );
		root.querySelector( '.ufw-stage' ).classList.toggle( 'is-split', m === 'split' );
		draw();
	}

	function activate( d ) {
		active = d; duration = durOf( d ); t = Math.min( t, duration );
		slider.max = ( merged ? totalDur() : duration ).toFixed( 2 ); shownFrame = shownScan = -1;
		drivesEl.querySelectorAll( 'button' ).forEach( b => b.setAttribute( 'aria-pressed', ( merged ? b.dataset.drive === 'all' : +b.dataset.drive === d.id ) ? 'true' : 'false' ) );
		inset.hidden = simMode === 'drive' || ! d.frames || ! layers.camera;
		say( d.placement === 'unaligned' ? 'This recording is not placed in the world yet, so it is shown on its own.' : ( simMode === 'drive' && ! activeNavGrids().length ? 'No floor plan for this recording — wall collision and live LiDAR are off.' : '' ) );
		if ( simMode === 'drive' ) { spawnDrive( d, 0 ); draw(); return; }
		update(); placeCamera( true ); draw();
	}

	/* ---------- load ---------- */
	function loadDrive( d ) {
		return Promise.all( [ get( d, 'map.json', 'json' ), get( d, 'path.json', 'json' ), get( d, 'map.bin' ),
			get( d, 'frames.json', 'json' ).catch( () => null ), get( d, 'scans.json', 'json' ).catch( () => null ),
			get( d, 'plan.json', 'json' ).catch( () => null ), get( d, 'plan.bin' ).catch( () => null ), get( d, 'map_rgb.bin' ).catch( () => null ),
			get( d, 'mesh.json', 'json' ).catch( () => null ), get( d, 'mesh.bin' ).catch( () => null ) ] )
			.then( ( [ meta, path, map, frames, scans, plan, planBuf, rgbBuf, mesh, meshBuf ] ) => {
				Object.assign( d, { meta, path, frames, scans, plan, planBuf: plan ? planBuf : null, navGrid: plan ? buildNavGrid( plan, planBuf, d.T ) : null, rgbBuf, mesh, meshBuf: mesh ? meshBuf : null } );
				buildMap( d, map ); buildTrail( d );
				if ( frames ) d.frameChunk = chunkLoader( d, 'frames', frames.chunks );
				if ( scans ) d.scanChunk = chunkLoader( d, 'scans', scans.chunks );
				return d;
			} );
	}

	function loadMerged( filesUrl ) {
		const m = { id: 'merged', files: filesUrl, T: [ 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1 ], placement: 'origin' };
		return Promise.all( [ get( m, 'map.json', 'json' ), get( m, 'map.bin' ),
			get( m, 'plan.json', 'json' ).catch( () => null ), get( m, 'plan.bin' ).catch( () => null ), get( m, 'map_rgb.bin' ).catch( () => null ),
			get( m, 'mesh.json', 'json' ).catch( () => null ), get( m, 'mesh.bin' ).catch( () => null ) ] )
			.then( ( [ meta, map, plan, planBuf, rgbBuf, mesh, meshBuf ] ) => {
				Object.assign( m, { meta, plan, planBuf: plan ? planBuf : null, navGrid: plan ? buildNavGrid( plan, planBuf, m.T ) : null, rgbBuf, mesh, meshBuf: mesh ? meshBuf : null } );
				buildMap( m, map );
				return m;
			} )
			.catch( () => null );
	}

	fetch( C.rest + '/worlds/' + C.world + '/view', { credentials: 'same-origin', headers: { 'X-WP-Nonce': C.nonce } } ).then( r => {
		if ( ! r.ok ) throw new Error( 'HTTP ' + r.status );
		return r.json();
	} ).then( w => {
		drives = ( w.drives || [] ).filter( d => d.state === 'ready' );
		if ( ! drives.length ) { say( 'No recording of this world is ready yet.' ); return; }
		say( 'Loading the 3D map…' );
		const loaders = drives.map( loadDrive );
		const mergedPromise = w.mergedFiles ? loadMerged( w.mergedFiles ) : Promise.resolve( null );
		return Promise.all( [ Promise.all( loaders ), mergedPromise ] ).then( ( [ , m ] ) => {
			mergedWorld = m;
			// Recordings play in the order they were recorded on the car, not the order they were uploaded.
			drives.sort( ( a, b ) => ( a.meta.t0_epoch || 0 ) - ( b.meta.t0_epoch || 0 ) );
			const maxN = Math.max( 180, ...drives.map( d => ( d.scans && Array.isArray( d.scans.n ) ) ? d.scans.n.reduce( ( m, v ) => ( v > m ? v : m ), 1 ) : 1 ) );
			const g = new THREE.BufferGeometry(); g.setAttribute( 'position', new THREE.BufferAttribute( new Float32Array( 3 * maxN ), 3 ) ); g.setDrawRange( 0, 0 );
			scanObj = new THREE.Points( g, new THREE.PointsMaterial( { color: 0x5EEAD4, size: ( narrow() ? 2.4 : 3 ) * Math.min( window.devicePixelRatio || 1, 2 ), sizeAttenuation: false, transparent: true, opacity: 0.95, depthWrite: false } ) );
			scanObj.matrixAutoUpdate = false; scanObj.frustumCulled = false; scene.add( scanObj );
			const esc = s => String( s == null ? '' : s ).replace( /[&<>"']/g, c => ( { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ c ] ) );
			drivesEl.innerHTML = drives.length > 1 ? '<button type="button" data-drive="all" aria-pressed="true">All</button>' + drives.map( d => '<button type="button" data-drive="' + esc( d.id ) + '" aria-pressed="false">' + esc( d.name ) + '</button>' ).join( '' ) : '';
			say( '' ); size(); activate( drives[ 0 ] ); requestAnimationFrame( loop );
		} );
	} ).catch( e => say( 'The world could not be loaded: ' + e.message ) );

	/* ---------- controls ---------- */
	playBtn.addEventListener( 'click', () => setPlaying( ! playing ) );
	slider.addEventListener( 'input', () => {
		let g = +slider.value;
		if ( merged && drives.length > 1 ) {               // which recording this moment of "All" falls in
			let d = drives[ drives.length - 1 ];
			for ( const x of drives ) { if ( g < offsetOf( x ) + durOf( x ) ) { d = x; break; } }
			g -= offsetOf( d );
			if ( d !== active ) { t = g; activate( d ); return; }
		}
		t = g; update();
	} );
	root.querySelectorAll( '[data-speed]' ).forEach( b => b.addEventListener( 'click', () => {
		speed = +b.dataset.speed; root.querySelectorAll( '[data-speed]' ).forEach( x => x.setAttribute( 'aria-pressed', x === b ? 'true' : 'false' ) );
	} ) );
	root.querySelectorAll( '[data-view]' ).forEach( b => b.addEventListener( 'click', () => setView( b.dataset.view ) ) );
	root.querySelectorAll( '[data-mode]' ).forEach( b => b.addEventListener( 'click', () => setMode( b.dataset.mode ) ) );
	root.querySelectorAll( '[data-sim-mode]' ).forEach( b => b.addEventListener( 'click', () => setSimMode( b.dataset.simMode ) ) );
	if ( resetBtn ) resetBtn.addEventListener( 'click', resetDrive );
	if ( drivePadEl ) {
		drivePadEl.querySelectorAll( '[data-pad]' ).forEach( b => {
			const pad = b.dataset.pad;
			const press = e => {
				e.preventDefault();
				if ( e.pointerId !== undefined && b.setPointerCapture ) { try { b.setPointerCapture( e.pointerId ); } catch {} }
				heldPads.add( pad );
				readDriveInput();
			};
			const release = () => { heldPads.delete( pad ); readDriveInput(); };
			b.addEventListener( 'pointerdown', press );
			b.addEventListener( 'pointerup', release );
			b.addEventListener( 'pointercancel', release );
			b.addEventListener( 'lostpointercapture', release );
			b.addEventListener( 'pointerleave', e => { if ( ! b.hasPointerCapture || ! b.hasPointerCapture( e.pointerId ) ) release(); } );
			b.addEventListener( 'keydown', e => {
				if ( e.key === 'Enter' || e.key === ' ' ) { e.preventDefault(); e.stopPropagation(); heldPads.add( pad ); readDriveInput(); }
			} );
			b.addEventListener( 'keyup', e => {
				if ( e.key === 'Enter' || e.key === ' ' ) { e.preventDefault(); e.stopPropagation(); release(); }
			} );
		} );
	}
	root.querySelectorAll( '[data-layer]' ).forEach( b => b.addEventListener( 'click', () => {
		const k = b.dataset.layer; layers[ k ] = ! layers[ k ]; b.setAttribute( 'aria-pressed', layers[ k ] ? 'true' : 'false' );
		if ( k === 'ceiling' ) show( mode === 'split' ? 'points' : mode );
		if ( k === 'scan' && scanObj ) { scanObj.visible = layers.scan; shownScan = -1; }
		if ( k === 'camera' ) { inset.hidden = simMode === 'drive' || ! layers.camera || ! ( active && active.frames ); shownFrame = -1; }
		if ( simMode === 'drive' ) syncDriveFrame(); else update();
	} ) );
	drivesEl.addEventListener( 'click', e => {
		const b = e.target.closest( '[data-drive]' ); if ( ! b ) return;
		if ( b.dataset.drive === 'all' ) { merged = true; activate( active || drives[ 0 ] ); }
		else { merged = false; t = 0; activate( drives.find( d => d.id === +b.dataset.drive ) ); }
	} );
	renderer.domElement.addEventListener( 'pointerdown', () => { if ( view !== 'free' ) setView( 'free' ); } );
	new ResizeObserver( size ).observe( holder );
	// "3D simulation | Sensor replay" switch (worlds with a replay clip)
	const page = root.closest( '[data-ufw-page]' );
	if ( page ) {
		const tabs = Array.from( page.querySelectorAll( '[data-panel]' ) );
		const activateTab = ( b, focus ) => {
			const want = b.dataset.panel;
			tabs.forEach( x => {
				const on = x === b;
				x.setAttribute( 'aria-selected', on ? 'true' : 'false' );
				x.tabIndex = on ? 0 : -1;
			} );
			page.querySelectorAll( '[data-panel-body]' ).forEach( x => { x.hidden = x.dataset.panelBody !== want; } );
			if ( focus ) b.focus();
			if ( want !== 'sim' ) setPlaying( false ); else size();
		};
		tabs.forEach( ( b, idx ) => {
			b.addEventListener( 'click', () => activateTab( b, false ) );
			b.addEventListener( 'keydown', e => {
				if ( ! tabs.length ) return;
				let next = idx;
				if ( e.key === 'ArrowRight' ) next = ( idx + 1 ) % tabs.length;
				else if ( e.key === 'ArrowLeft' ) next = ( idx - 1 + tabs.length ) % tabs.length;
				else if ( e.key === 'Home' ) next = 0;
				else if ( e.key === 'End' ) next = tabs.length - 1;
				else return;
				e.preventDefault();
				activateTab( tabs[ next ], true );
			} );
		} );
	}
	const DRIVE_CODES = new Set( [ 'KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space' ] );
	document.addEventListener( 'keydown', e => {
		if ( document.hidden || ! holder.clientWidth || e.target.closest( 'input, textarea, select' ) ) return;
		if ( simMode === 'drive' ) {
			if ( e.target.closest( 'button, a, [role="tab"]' ) ) return;
			if ( DRIVE_CODES.has( e.code ) ) { e.preventDefault(); heldKeys.add( e.code ); readDriveInput(); return; }
			if ( e.code === 'KeyR' ) { e.preventDefault(); resetDrive(); return; }
			return;
		}
		if ( e.target.closest( 'button, a, [role="tab"]' ) ) return;
		if ( e.code === 'Space' ) { e.preventDefault(); setPlaying( ! playing ); }
	} );
	document.addEventListener( 'keyup', e => {
		if ( heldKeys.has( e.code ) ) { heldKeys.delete( e.code ); readDriveInput(); }
	} );
	window.addEventListener( 'blur', () => {
		if ( heldKeys.size || heldPads.size ) { heldKeys.clear(); heldPads.clear(); readDriveInput(); }
	} );
}() );
