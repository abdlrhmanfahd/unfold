import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function loadBrowserScript( relPath ) {
	const code = fs.readFileSync( new URL( '../../' + relPath, import.meta.url ), 'utf8' );
	const sandbox = {
		window: {},
		document: {
			querySelector: () => null,
			querySelectorAll: () => [],
		},
		location: { hash: '' },
		URL,
		encodeURIComponent,
		decodeURIComponent,
		setTimeout,
		clearTimeout,
	};
	vm.runInNewContext( code, sandbox );
	return sandbox.window;
}

test( 'Related research exposes redirected AI providers and filters checked papers in prompt', () => {
	const win = loadBrowserScript( 'wp-content/plugins/unfold/assets/js/qcar-project.js' );
	const api = win.UnfoldResearch;
	assert.ok( api, 'UnfoldResearch API should be registered' );

	const ids = Array.from( api.AI_PROVIDERS, p => p.id );
	assert.deepEqual( ids, [ 'claude', 'chatgpt', 'perplexity', 'grok', 'copilot' ] );
	for ( const p of api.AI_PROVIDERS ) {
		assert.match( p.url, /^https:\/\/.+\?q=$/ );
	}

	const papers = [
		{ id: 'https://openalex.org/W1', doi: 'https://doi.org/10.1000/a', display_name: 'Paper One', publication_year: 2025 },
		{ id: 'https://openalex.org/W2', doi: 'https://doi.org/10.1000/b', display_name: 'Paper Two', publication_year: 2026 },
	];

	const onlySecond = api.buildResearchPrompt( 'QCar LiDAR project', papers, new Set( [ 1 ] ) );
	assert.doesNotMatch( onlySecond, /Paper One/ );
	assert.match( onlySecond, /1\. Paper Two \(2026\) https:\/\/doi\.org\/10\.1000\/b/ );

	const none = api.buildResearchPrompt( 'QCar LiDAR project', papers, new Set() );
	assert.doesNotMatch( none, /Related papers:/ );
} );

test( 'Related research falls back cleanly to Crossref when OpenAlex returns 503', async () => {
	const win = loadBrowserScript( 'wp-content/plugins/unfold/assets/js/qcar-project.js' );
	const api = win.UnfoldResearch;

	const openAlexCalls = [];
	const crossrefCalls = [];
	const mockFetch = async url => {
		if ( url.startsWith( 'https://api.openalex.org/' ) ) {
			openAlexCalls.push( url );
			return { ok: false, status: 503, json: async () => ( {} ) };
		}
		if ( url.startsWith( 'https://api.crossref.org/' ) ) {
			crossrefCalls.push( url );
			return {
				ok: true,
				status: 200,
				json: async () => ( {
					message: {
						items: [
							{
								DOI: '10.1109/IV.2025.001',
								title: [ 'LiDAR Safety Envelope for Autonomous Cars' ],
								published: { 'date-parts': [ [ 2025 ] ] },
								'is-referenced-by-count': 12,
								'container-title': [ 'IEEE IV' ],
								URL: 'https://ieeexplore.ieee.org/document/123',
							},
						],
					},
				} ),
			};
		}
		throw new Error( 'Unexpected URL: ' + url );
	};

	const res = await api.fetchPapers( 'QCar LiDAR obstacle detection', mockFetch );
	assert.equal( openAlexCalls.length, 1 );
	assert.equal( crossrefCalls.length, 1 );
	assert.equal( res.source, 'crossref' );
	assert.equal( res.papers.length, 1 );
	assert.equal( res.papers[ 0 ].display_name, 'LiDAR Safety Envelope for Autonomous Cars' );
	assert.equal( res.papers[ 0 ].publication_year, 2025 );
	assert.equal( res.papers[ 0 ].cited_by_count, 12 );
	assert.equal( res.papers[ 0 ].doi, 'https://doi.org/10.1109/IV.2025.001' );
} );

test( 'Recorded data CSV plotter handles categorical x, unordered scatter x, quoted numbers, and legend placement', () => {
	const win = loadBrowserScript( 'wp-content/plugins/unfold/assets/js/project.js' );
	const csv = win.UnfoldCsvPlot;
	assert.ok( csv, 'UnfoldCsvPlot API should be registered' );

	// 1. Categorical x column (e.g. block_id = B01, B02, B03) stays string category with lines+markers.
	const catCsv = 'block_id,block_loss,cmin_m\n"B01","0.25","1.2"\n"B02","0.10","1.5"\n"B03","0.05","1.8"\n';
	const catSpec = csv.buildPlotSpec( catCsv, [ 'block_id', 'block_loss', 'cmin_m' ], { block_loss: 'loss units', cmin_m: 'm' } );
	assert.deepEqual( Array.from( catSpec.traces[ 0 ].x ), [ 'B01', 'B02', 'B03' ] );
	assert.deepEqual( Array.from( catSpec.traces[ 0 ].y ), [ 0.25, 0.1, 0.05 ] );
	assert.equal( catSpec.traces[ 0 ].mode, 'lines+markers' );
	assert.ok( catSpec.layout.legend.y > 1, 'horizontal legend sits above plot to avoid overlapping x title' );
	assert.equal( catSpec.layout.xaxis.automargin, true );

	// 2. Non-monotonic numeric x (e.g. per-run t_cmin jumping up/down) uses markers instead of zig-zag lines.
	const scatterCsv = 't_cmin,cmin_m,loss\n5.2,0.4,0.1\n3.8,0.9,0.2\n6.7,0.3,0.4\n4.1,0.7,0.15\n';
	const scatterSpec = csv.buildPlotSpec( scatterCsv, [ 't_cmin', 'cmin_m', 'loss' ], { t_cmin: 's' } );
	assert.equal( scatterSpec.traces[ 0 ].mode, 'markers' );

	// 3. Monotonic time-series x uses clean lines.
	const tsCsv = 't,v\n0.0,0.2\n0.1,0.5\n0.2,0.6\n';
	const tsSpec = csv.buildPlotSpec( tsCsv, [ 't', 'v' ], { t: 's', v: 'm/s' } );
	assert.equal( tsSpec.traces[ 0 ].mode, 'lines' );

	// 4. Narrow plots stack legend entries at full width to avoid overlap on mobile.
	const mobSpec = csv.buildPlotSpec( catCsv, [ 'block_id', 'block_loss', 'cmin_m' ], { block_loss: 'loss units', cmin_m: 'm' }, 340 );
	assert.equal( mobSpec.layout.legend.entrywidth, 0.98 );
	assert.ok( mobSpec.layout.margin.t >= 70 );
} );

test( 'Portal live extraction progress helper reflects real backend stages and streamed chars', () => {
	const win = loadBrowserScript( 'wp-content/plugins/unfold/assets/js/portal.js' );
	const api = win.UnfoldPortalHelpers;
	assert.ok( api, 'UnfoldPortalHelpers should be registered' );

	const queued = api.formatExtractProgress( 'queued', null );
	assert.equal( queued.pct, 5 );
	assert.equal( queued.milestones[ 0 ].status, 'pending' );

	const aiProg = api.formatExtractProgress( 'extracting', {
		progress: {
			stage: 'ai',
			label: 'Extracting with qwen3:14b…',
			detail: 'Writing structured fields…',
			pct: 64,
			chars: 1900,
		},
	} );
	assert.equal( aiProg.pct, 64 );
	assert.equal( aiProg.title, 'Extracting with qwen3:14b…' );
	assert.match( aiProg.detail, /Writing structured fields/ );
	assert.match( aiProg.detail, /chars received/ );
	assert.deepEqual(
		Array.from( aiProg.milestones, m => m.status ),
		[ 'done', 'done', 'active', 'pending' ]
	);

	const savingProg = api.formatExtractProgress( 'extracting', {
		progress: { stage: 'saving', label: 'Saving…', pct: 95 },
	} );
	assert.deepEqual(
		Array.from( savingProg.milestones, m => m.status ),
		[ 'done', 'done', 'done', 'active' ]
	);

	// Instructor projects skip the Instructor review step in the progress stepper.
	const instSteps = api.stepper( 'approved', true );
	const studSteps = api.stepper( 'submitted', false );
	assert.equal( instSteps.includes( 'Instructor review' ), false );
	assert.equal( studSteps.includes( 'Instructor review' ), true );

	assert.ok( typeof api.buildChatPrefillUrl === 'function' );
	const gpt = api.buildChatPrefillUrl( 'chatgpt', 'https://chatgpt.com/', 'Extract project JSON' );
	assert.equal( gpt.prefilled, true );
	assert.equal( gpt.url, 'https://chatgpt.com/?q=Extract%20project%20JSON' );

	const claude = api.buildChatPrefillUrl( 'claude', 'https://claude.ai/', 'Extract project JSON' );
	assert.equal( claude.prefilled, true );
	assert.equal( claude.url, 'https://claude.ai/new?q=Extract%20project%20JSON' );

	const gem = api.buildChatPrefillUrl( 'gemini', 'https://gemini.google.com/', 'Extract project JSON' );
	assert.equal( gem.prefilled, false );
	assert.equal( gem.url, 'https://gemini.google.com/' );

	const tooLong = api.buildChatPrefillUrl( 'chatgpt', 'https://chatgpt.com/', 'x'.repeat( 8000 ) );
	assert.equal( tooLong.prefilled, false );
	assert.equal( tooLong.url, 'https://chatgpt.com/' );
} );

test( 'Simulation templates validate path_follow and speed_loop physics checks', () => {
	const code = fs.readFileSync( new URL( '../../wp-content/plugins/unfold/assets/js/templates.js', import.meta.url ), 'utf8' );
	const sandbox = { window: {}, document: { querySelectorAll: () => [] }, ResizeObserver: class { observe() {} disconnect() {} } };
	vm.runInNewContext( code, sandbox );
	const T = sandbox.window.UnfoldTemplates;
	assert.ok( T.has( 'path_follow' ) );
	assert.ok( T.has( 'speed_loop' ) );
	assert.equal( T.has( 'unknown_template' ), false );

	const noRoute = T.check( 'path_follow', { inputs: {}, streams: [] } );
	assert.equal( noRoute.ok, false );

	const straight = T.check( 'path_follow', {
		inputs: { duration: 1, v_ref: 0.5, k: 1, b: 0, bhat: 0 },
		streams: [
			{ role: 'route', cols: { x: [ 0, 2 ], y: [ 0, 0 ] } },
			{ role: 'run', label: 'Straight', cols: { t: [ 0, 0.5, 1 ], e: [ 0, 0, 0 ] }, set: [] },
		],
	} );
	assert.equal( straight.ok, true );

	const noSpeed = T.check( 'speed_loop', { inputs: { v_ref: 0.5 }, streams: [] } );
	assert.equal( noSpeed.ok, false );

	const qcarTemplates = [ 'lidar_aeb', 'vision_gate', 'lane_keep', 'localization_ekf', 'mission_fsm' ];
	for ( const id of qcarTemplates ) {
		assert.equal( T.has( id ), true, 'Missing QCar 2 template: ' + id );
		assert.ok( T.label( id ).length > 2, 'Missing label for: ' + id );
		const res = T.check( id, { inputs: {}, streams: [] } );
		assert.equal( res.ok, true, 'Parameter-driven check should pass without CSV: ' + id );
		const els = {};
		const makeSubEl = () => ( {
			value: '',
			textContent: '',
			innerHTML: '',
			clientWidth: 0,
			classList: { add() {}, remove() {}, toggle() {} },
			addEventListener() {},
			setAttribute() {},
		} );
		const mountHost = {
			innerHTML: '',
			querySelector: sel => ( els[ sel ] = els[ sel ] || makeSubEl() ),
			querySelectorAll: () => [],
		};
		const stop = T.mount( mountHost, id, { inputs: {}, streams: [] } );
		assert.match( mountHost.innerHTML, /class="ufs"/ );
		assert.equal( typeof stop, 'function' );
		stop();
	}
} );

test( 'Auth script toggles password visibility and ARIA state cleanly', () => {
	const listeners = [];
	const input = { type: 'password' };
	const attrs = {};
	const btn = {
		textContent: 'Show',
		closest: () => ( { querySelector: () => input } ),
		addEventListener: ( ev, fn ) => listeners.push( { ev, fn } ),
		setAttribute: ( k, v ) => { attrs[ k ] = v; },
	};
	const code = fs.readFileSync( new URL( '../../wp-content/plugins/unfold/assets/js/auth.js', import.meta.url ), 'utf8' );
	vm.runInNewContext( code, { window: {}, document: { querySelectorAll: () => [ btn ] } } );
	assert.equal( listeners.length, 1 );
	listeners[ 0 ].fn();
	assert.equal( input.type, 'text' );
	assert.equal( btn.textContent, 'Hide' );
	assert.equal( attrs[ 'aria-pressed' ], 'true' );
	listeners[ 0 ].fn();
	assert.equal( input.type, 'password' );
	assert.equal( btn.textContent, 'Show' );
	assert.equal( attrs[ 'aria-pressed' ], 'false' );
} );

test( 'Instructor decision form validates empty return note and posts approve decision', async () => {
	const msgEl = { textContent: '' };
	const noteInput = { value: '   ', focused: false, focus() { this.focused = true; } };
	const buttons = [ { value: 'approve', disabled: false, addEventListener() {} }, { value: 'changes', disabled: false, addEventListener() {} } ];
	let submitHandler = null;
	const formEl = {
		note: noteInput,
		getAttribute: () => '77',
		querySelector: sel => ( sel === '.uf-decision-msg' ? msgEl : null ),
		querySelectorAll: () => buttons,
		addEventListener: ( ev, fn ) => { if ( ev === 'submit' ) submitHandler = fn; },
	};
	const assignMsg = { textContent: '' };
	let assignSubmit = null;
	const assignForm = {
		reviewer_id: { value: '12' },
		getAttribute: () => '77',
		querySelector: sel => ( sel === '.uf-assign-msg' ? assignMsg : sel === 'button[type=submit]' ? { disabled: false } : null ),
		addEventListener: ( ev, fn ) => { if ( ev === 'submit' ) assignSubmit = fn; },
	};
	const roleMsg = { textContent: '' };
	let roleChange = null;
	const roleSel = {
		value: 'unfold_instructor',
		disabled: false,
		getAttribute: () => '15',
		closest: () => ( { querySelector: () => roleMsg } ),
		addEventListener: ( ev, fn ) => { if ( ev === 'change' ) roleChange = fn; },
	};
	const fetchCalls = [];
	const code = fs.readFileSync( new URL( '../../wp-content/plugins/unfold/assets/js/instructor.js', import.meta.url ), 'utf8' );
	vm.runInNewContext( code, {
		window: { UNFOLD_PORTAL: { rest: 'http://localhost:8881/rest', nonce: 'n1' } },
		document: {
			querySelector: sel => ( sel === '[data-uf-decision]' ? formEl : sel === '[data-uf-assign]' ? assignForm : null ),
			querySelectorAll: sel => ( sel === '[data-uf-role-select]' ? [ roleSel ] : [] ),
		},
		location: { reload() {} },
		setTimeout,
		fetch: async ( url, opts ) => {
			fetchCalls.push( { url, opts } );
			return { ok: true, json: async () => ( { ok: true } ) };
		},
	} );
	assert.ok( submitHandler );
	// Returning without note warns instead of posting.
	submitHandler( { preventDefault() {}, submitter: { value: 'changes' } } );
	assert.match( msgEl.textContent, /Write a note/ );
	assert.equal( noteInput.focused, true );
	assert.equal( fetchCalls.length, 0 );

	// Approve posts to /projects/77/review.
	noteInput.value = 'Looks good';
	submitHandler( { preventDefault() {}, submitter: { value: 'approve' } } );
	await new Promise( r => setTimeout( r, 10 ) );
	assert.equal( fetchCalls.length, 1 );
	assert.equal( fetchCalls[ 0 ].url, 'http://localhost:8881/rest/projects/77/review' );
	assert.equal( JSON.parse( fetchCalls[ 0 ].opts.body ).decision, 'approve' );

	// Lead Instructor reviewer reassignment posts to /projects/77/reviewer.
	assert.ok( assignSubmit );
	assignSubmit( { preventDefault() {} } );
	await new Promise( r => setTimeout( r, 10 ) );
	assert.equal( fetchCalls[ 1 ].url, 'http://localhost:8881/rest/projects/77/reviewer' );
	assert.equal( JSON.parse( fetchCalls[ 1 ].opts.body ).reviewer_id, 12 );

	// Team role delegation posts to /team/role.
	assert.ok( roleChange );
	roleChange();
	await new Promise( r => setTimeout( r, 10 ) );
	assert.equal( fetchCalls[ 2 ].url, 'http://localhost:8881/rest/team/role' );
	assert.deepEqual( JSON.parse( fetchCalls[ 2 ].opts.body ), { user_id: 15, role: 'unfold_instructor' } );
} );

test( 'Gallery search, topic filter, and sort order update card visibility cleanly', () => {
	const makeCard = ( idx, title, date, keywords, search ) => ( {
		hidden: false,
		attrs: {
			'data-order': String( idx ),
			'data-title': title.toLowerCase(),
			'data-date': String( date ),
			'data-keywords': JSON.stringify( keywords ),
			'data-search': search.toLowerCase(),
		},
		getAttribute( k ) { return this.attrs[ k ] || ''; },
	} );
	const cards = [
		makeCard( 0, 'Zeta Controller', 100, [ 'PID' ], 'zeta controller pid' ),
		makeCard( 1, 'Alpha LiDAR', 300, [ 'LiDAR' ], 'alpha lidar obstacle' ),
	];
	const appended = [];
	const list = { appendChild: c => appended.push( c ) };
	const kw = { value: '', addEventListener( ev, fn ) { this[ 'on_' + ev ] = fn; } };
	const search = { value: '', addEventListener( ev, fn ) { this[ 'on_' + ev ] = fn; } };
	const sort = { value: 'featured', addEventListener( ev, fn ) { this[ 'on_' + ev ] = fn; } };
	const count = { textContent: '' };
	const none = { hidden: true };
	const gallery = {
		querySelector( sel ) {
			if ( sel === '.uf-cards' ) return list;
			if ( sel === '[data-uf-filter="keyword"]' ) return kw;
			if ( sel === '[data-uf-search]' ) return search;
			if ( sel === '[data-uf-sort]' ) return sort;
			if ( sel === '[data-uf-count]' ) return count;
			if ( sel === '[data-uf-none]' ) return none;
			return null;
		},
		querySelectorAll: () => cards,
		addEventListener() {},
	};
	const code = fs.readFileSync( new URL( '../../wp-content/plugins/unfold/assets/js/gallery.js', import.meta.url ), 'utf8' );
	vm.runInNewContext( code, { window: {}, document: { querySelectorAll: () => [ gallery ] } } );

	search.value = 'lidar';
	search.on_input();
	assert.equal( cards[ 0 ].hidden, true );
	assert.equal( cards[ 1 ].hidden, false );
	assert.equal( count.textContent, '1 project' );

	appended.length = 0;
	search.value = '';
	sort.value = 'az';
	sort.on_change();
	assert.equal( appended[ 0 ].attrs[ 'data-title' ], 'alpha lidar' );
	assert.equal( count.textContent, '2 projects' );
} );

test( '3D worlds panel renders merge controls and dispatches POST /worlds/<id>/merge', async () => {
	const fetchCalls = [];
	let clickHandler = null;
	const root = {
		innerHTML: '',
		querySelector: () => null,
		querySelectorAll: () => [],
		addEventListener( ev, fn ) {
			if ( ev === 'click' ) clickHandler = fn;
		},
	};
	const code = fs.readFileSync( new URL( '../../wp-content/plugins/unfold/assets/js/worlds.js', import.meta.url ), 'utf8' );
	vm.runInNewContext( code, {
		window: {
			UNFOLD_WORLDS: {
				rest: 'http://localhost:8881/rest',
				nonce: 'n1',
				worldUrl: 'http://localhost:8881/world/__ID__',
				workerSeen: 0,
				now: Math.floor( Date.now() / 1000 ),
			},
		},
		document: {
			hidden: false,
			activeElement: null,
			querySelector: sel => ( sel === '[data-ufw-list]' ? root : null ),
			addEventListener() {},
		},
		fetch: async ( url, opts ) => {
			fetchCalls.push( { url, opts } );
			if ( opts.method === 'GET' ) {
				return {
					ok: true,
					text: async () => JSON.stringify( [
						{
							id: 137,
							name: 'Lab building',
							published: false,
							url: '',
							merged: false,
							mergePending: false,
							drives: [
								{ id: 149, name: 'Part 1', state: 'ready', placement: 'origin', summary: { duration_s: 180, path_length_m: 95, map_points: 733346 } },
								{ id: 150, name: 'Part 2', state: 'ready', placement: 'matched', summary: { duration_s: 180, path_length_m: 81, map_points: 695294, link: { shared_wall_m: 435 } } },
							],
						},
					] ),
				};
			}
			return { ok: true, text: async () => '{}' };
		},
		setInterval: () => 0,
		alert() {},
	} );

	await new Promise( r => setTimeout( r, 10 ) );
	assert.match( root.innerHTML, /Merge 3D maps/ );
	assert.match( root.innerHTML, /data-merge="137"/ );
	assert.ok( clickHandler );

	clickHandler( { target: { closest: sel => ( sel === '[data-merge]' ? { dataset: { merge: '137' }, disabled: false } : null ) } } );
	await new Promise( r => setTimeout( r, 10 ) );
	const mergeCall = fetchCalls.find( c => c.url.endsWith( '/worlds/137/merge' ) );
	assert.ok( mergeCall, 'Expected POST /worlds/137/merge' );
	assert.equal( mergeCall.opts.method, 'POST' );
	assert.deepEqual( JSON.parse( mergeCall.opts.body ), { relink: true } );
} );

test( 'UnfoldWorldDrive handles odd-byte plan grids, Ackermann driving, wall sliding, and 2D LiDAR raycasting', () => {
	const win = loadBrowserScript( 'wp-content/plugins/unfold/assets/js/world.js' );
	const api = win.UnfoldWorldDrive;
	assert.ok( api, 'UnfoldWorldDrive helper should be registered' );

	// 41x41 (odd 1681-byte state section) corridor plan: floor along y in [0.5, 2.5], walls at y >= 2.5 and y <= 0.5
	const W = 41, H = 41, cell = 0.1, x0 = 0, y0 = 0;
	const buf = new ArrayBuffer( W * H * 3 );
	const st = new Uint8Array( buf, 0, W * H );
	const fz = new Int16Array( W * H );
	for ( let j = 0; j < H; j++ ) {
		for ( let i = 0; i < W; i++ ) {
			const idx = j * W + i;
			fz[ idx ] = -35; // -0.35 m floor
			st[ idx ] = ( j <= 5 || j >= 25 ) ? 2 : 1;
		}
	}
	new Uint8Array( buf, W * H, W * H * 2 ).set( new Uint8Array( fz.buffer ) );

	const nav = api.buildNavGrid( { W, H, cell, x0, y0 }, buf );
	assert.ok( nav, 'buildNavGrid handles odd W*H buffer offsets safely' );
	const grids = [ nav ];

	// Step forward smoothly from center of corridor (1.0, 1.5)
	let car = { x: 1.0, y: 1.5, z: -0.35, yaw: 0, v: 0, steer: 0, dist: 0 };
	for ( let k = 0; k < 20; k++ ) car = api.stepDrive( car, { throttle: 1, steer: 0 }, 0.05, grids );
	assert.ok( car.x > 1.5, 'car drives forward along +x' );
	assert.ok( car.v > 0.5, 'car accelerates smoothly' );
	assert.equal( car.z, -0.35 );

	// Steer north toward wall at y=2.5 and verify wall collision prevents clipping into state=2 while sliding +x
	for ( let k = 0; k < 60; k++ ) car = api.stepDrive( car, { throttle: 1, steer: 1 }, 0.05, grids );
	assert.equal( api.hitsWall( grids, car.x, car.y ), false, 'car stays outside wall collision envelope' );
	assert.ok( car.y < 2.5, 'car stops before wall at y=2.5' );

	// Live 2D LiDAR raycast detects surrounding walls
	const scan = api.castLidar2D( grids, 1.5, 1.5, -0.35, 72, 6.0 );
	assert.ok( scan.count > 20, '2D LiDAR detects walls along corridor' );
	assert.ok( Math.abs( scan.points[ 2 ] - ( -0.35 + api.DRIVE.lidarHeight ) ) < 0.01 );
} );

test( 'Workspace AI selector defaults to Gemini, removes Quick Extract, and shows Gemini guide only when Gemini is chosen', async () => {
	const win = loadBrowserScript( 'wp-content/plugins/unfold/assets/js/portal.js' );
	const mountAi = win.UnfoldPortalHelpers && win.UnfoldPortalHelpers.mountAi;
	assert.ok( mountAi, 'UnfoldPortalHelpers.mountAi should be exported' );

	const makeEl = () => ( {
		value: '',
		hidden: false,
		innerHTML: '',
		textContent: '',
		placeholder: '',
		listeners: {},
		addEventListener( ev, fn ) { ( this.listeners[ ev ] = this.listeners[ ev ] || [] ).push( fn ); },
		trigger( ev ) { ( this.listeners[ ev ] || [] ).forEach( fn => fn() ); },
		focus() {},
	} );
	const byokBox = makeEl();
	const geminiGuide = makeEl();
	const imgNote = makeEl();
	const provEl = makeEl();
	const modelSel = makeEl();
	const modelCustom = makeEl();
	const urlRow = makeEl();
	const urlEl = makeEl();
	const keyEl = makeEl();
	const statusEl = makeEl();
	const clearBtn = makeEl();
	const keyLink = makeEl();
	const msgEl = makeEl();
	const refreshBtn = makeEl();
	const saveBtn = makeEl();
	const host = {
		innerHTML: '',
		querySelector( sel ) {
			return {
				'[data-uf-ai-byok]': byokBox,
				'[data-uf-gemini-guide]': geminiGuide,
				'[data-uf-api-key-link]': keyLink,
				'[data-uf-ai-img-note]': imgNote,
				'[data-uf-ai-provider]': provEl,
				'[data-uf-ai-model-select]': modelSel,
				'[data-uf-ai-model-custom]': modelCustom,
				'[data-uf-ai-url-row]': urlRow,
				'[data-uf-ai-url]': urlEl,
				'[data-uf-ai-key]': keyEl,
				'[data-uf-ai-status]': statusEl,
				'[data-uf-ai-clear]': clearBtn,
				'[data-uf-ai-msg]': msgEl,
				'[data-uf-ai-refresh]': refreshBtn,
				'[data-uf-ai-save]': saveBtn,
			}[ sel ] || null;
		},
		querySelectorAll: () => [],
	};
	provEl.value = 'gemini';

	const ctrl = mountAi( host, {
		ai: {
			presets: [],
			user: { mode: 'byok', provider: 'gemini', model: 'gemini-4-hydrogen', has_key: false },
			defaults: { gemini: 'gemini-4-hydrogen', openai_compat: 'llama-3.3-70b-versatile' },
			models: { gemini: [ 'gemini-4-hydrogen', 'gemini-3.1-pro', 'gemini-3.1-flash' ], openai_compat: [ 'llama-3.3-70b-versatile' ] },
		},
		api: async () => ( { models: [] } ),
	} );

	assert.doesNotMatch( host.innerHTML, /Quick Extract/ );
	assert.doesNotMatch( host.innerHTML, /value="quick"/ );
	assert.doesNotMatch( host.innerHTML, /gemini-2\.|qwen2\.5/ );
	assert.match( host.innerHTML, /https:\/\/aistudio\.google\.com\/apikey/ );
	assert.match( host.innerHTML, /data-uf-free-api="groq"/ );
	assert.match( host.innerHTML, /data-uf-free-api="openrouter"/ );
	assert.match( host.innerHTML, /data-uf-free-api="cerebras"/ );
	assert.match( host.innerHTML, /data-uf-free-api="mistral"/ );
	assert.match( host.innerHTML, /uf-gemini-steps/ );
	assert.equal( geminiGuide.hidden, false );
	assert.equal( keyLink.href, 'https://aistudio.google.com/apikey' );
	assert.equal( ctrl.payload().provider, 'gemini' );
	assert.equal( ctrl.payload().model, 'gemini-4-hydrogen' );
	assert.equal( ctrl.hasCredentials(), false );

	// Switching to openai_compat hides the Gemini setup steps and switches key link to Groq/OpenRouter.
	provEl.value = 'openai_compat';
	provEl.trigger( 'change' );
	assert.equal( geminiGuide.hidden, true );
	assert.equal( keyLink.href, 'https://console.groq.com/keys' );
	urlEl.value = 'https://openrouter.ai/api/v1';
	urlEl.trigger( 'input' );
	assert.equal( keyLink.href, 'https://openrouter.ai/keys' );

	// Pasting a Gemini AIza key switches back to Gemini and shows steps again.
	keyEl.value = 'AIzaSyFakeKeyValue1234567890';
	keyEl.trigger( 'input' );
	assert.equal( provEl.value, 'gemini' );
	assert.equal( geminiGuide.hidden, false );
	assert.equal( keyLink.href, 'https://aistudio.google.com/apikey' );
	assert.equal( ctrl.hasCredentials(), true );

	// Saved key on gemini does not satisfy hasCredentials() after switching to openai_compat.
	const provEl2 = makeEl();
	const keyEl2 = makeEl();
	const urlEl2 = makeEl();
	const urlRow2 = makeEl();
	const modelSel2 = makeEl();
	const modelCustom2 = makeEl();
	const msgEl2 = makeEl();
	provEl2.value = 'gemini';
	const host2 = {
		innerHTML: '',
		querySelector( sel ) {
			return {
				'[data-uf-ai-byok]': makeEl(),
				'[data-uf-gemini-guide]': makeEl(),
				'[data-uf-ai-img-note]': makeEl(),
				'[data-uf-ai-provider]': provEl2,
				'[data-uf-ai-model-select]': modelSel2,
				'[data-uf-ai-model-custom]': modelCustom2,
				'[data-uf-ai-url-row]': urlRow2,
				'[data-uf-ai-url]': urlEl2,
				'[data-uf-ai-key]': keyEl2,
				'[data-uf-ai-status]': makeEl(),
				'[data-uf-ai-clear]': makeEl(),
				'[data-uf-ai-msg]': msgEl2,
				'[data-uf-ai-refresh]': makeEl(),
				'[data-uf-ai-save]': makeEl(),
			}[ sel ] || null;
		},
		querySelectorAll: () => [],
	};
	const ctrl2 = mountAi( host2, {
		ai: {
			presets: [],
			user: { mode: 'byok', provider: 'gemini', model: 'gemini-4-hydrogen', has_key: true, key_hint: '1234' },
			defaults: { gemini: 'gemini-4-hydrogen', openai_compat: 'llama-3.3-70b-versatile' },
			models: { gemini: [ 'gemini-4-hydrogen', 'gemini-3.1-pro' ], openai_compat: [ 'llama-3.3-70b-versatile' ] },
		},
		api: async () => ( { models: [] } ),
	} );
	assert.equal( ctrl2.hasCredentials(), true );
	provEl2.value = 'openai_compat';
	provEl2.trigger( 'change' );
	assert.equal( ctrl2.hasCredentials(), false );

	// Live Groq model fetch drops absent defaults instead of keeping a 404 model selected.
	const provEl3 = makeEl();
	const keyEl3 = makeEl();
	const urlEl3 = makeEl();
	const urlRow3 = makeEl();
	const modelSel3 = makeEl();
	const modelCustom3 = makeEl();
	const msgEl3 = makeEl();
	const refreshBtn3 = makeEl();
	provEl3.value = 'gemini';
	const host3 = {
		innerHTML: '',
		querySelector( sel ) {
			return {
				'[data-uf-ai-byok]': makeEl(),
				'[data-uf-gemini-guide]': makeEl(),
				'[data-uf-groq-guide]': makeEl(),
				'[data-uf-api-key-link]': makeEl(),
				'[data-uf-ai-img-note]': makeEl(),
				'[data-uf-ai-provider]': provEl3,
				'[data-uf-ai-model-select]': modelSel3,
				'[data-uf-ai-model-custom]': modelCustom3,
				'[data-uf-ai-url-row]': urlRow3,
				'[data-uf-ai-url]': urlEl3,
				'[data-uf-ai-key]': keyEl3,
				'[data-uf-ai-status]': makeEl(),
				'[data-uf-ai-clear]': makeEl(),
				'[data-uf-ai-msg]': msgEl3,
				'[data-uf-ai-refresh]': refreshBtn3,
				'[data-uf-ai-save]': makeEl(),
			}[ sel ] || null;
		},
		querySelectorAll: () => [],
	};
	const ctrl3 = mountAi( host3, {
		ai: {
			presets: [],
			user: { mode: 'byok', provider: 'openai_compat', model: 'llama-3.3-70b-versatile', base_url: 'https://api.groq.com/openai/v1', has_key: true, key_hint: 'MSUZ' },
			defaults: { gemini: 'gemini-4-hydrogen', openai_compat: 'llama-3.3-70b-versatile' },
			models: { gemini: [ 'gemini-4-hydrogen' ], openai_compat: [ 'llama-3.3-70b-versatile' ] },
		},
		api: async () => ( { live: true, models: [ 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b' ] } ),
	} );
	refreshBtn3.trigger( 'click' );
	await new Promise( r => setImmediate( r ) );
	assert.equal( ctrl3.payload().model, 'openai/gpt-oss-120b' );

	// Paid API chips appear and switch provider, base_url, and models cleanly.
	assert.match( host.innerHTML, /data-uf-paid-api="openai"/ );
	assert.match( host.innerHTML, /data-uf-paid-api="anthropic"/ );
	assert.match( host.innerHTML, /data-uf-paid-api="gemini_paid"/ );

	const paidChips = [
		{ id: 'openai', listeners: {}, classList: { toggle() {} }, getAttribute: a => ( a === 'data-uf-paid-api' ? 'openai' : null ), addEventListener( ev, fn ) { this.listeners[ ev ] = fn; } },
		{ id: 'anthropic', listeners: {}, classList: { toggle() {} }, getAttribute: a => ( a === 'data-uf-paid-api' ? 'anthropic' : null ), addEventListener( ev, fn ) { this.listeners[ ev ] = fn; } },
	];
	const provEl4 = makeEl(), modelSel4 = makeEl(), modelCustom4 = makeEl(), urlEl4 = makeEl(), keyEl4 = makeEl(), msgEl4 = makeEl(), keyLink4 = makeEl();
	provEl4.value = 'gemini';
	const host4 = {
		innerHTML: '',
		querySelector( sel ) {
			return {
				'[data-uf-ai-byok]': makeEl(),
				'[data-uf-gemini-guide]': makeEl(),
				'[data-uf-groq-guide]': makeEl(),
				'[data-uf-api-key-link]': keyLink4,
				'[data-uf-ai-img-note]': makeEl(),
				'[data-uf-ai-provider]': provEl4,
				'[data-uf-ai-model-select]': modelSel4,
				'[data-uf-ai-model-custom]': modelCustom4,
				'[data-uf-ai-url-row]': makeEl(),
				'[data-uf-ai-url]': urlEl4,
				'[data-uf-ai-key]': keyEl4,
				'[data-uf-ai-status]': makeEl(),
				'[data-uf-ai-clear]': makeEl(),
				'[data-uf-ai-msg]': msgEl4,
				'[data-uf-ai-refresh]': makeEl(),
				'[data-uf-ai-save]': makeEl(),
			}[ sel ] || null;
		},
		querySelectorAll( sel ) {
			if ( sel === '[data-uf-paid-api]' || sel === '[data-uf-free-api], [data-uf-paid-api]' ) return paidChips;
			return [];
		},
	};
	const ctrl4 = mountAi( host4, {
		ai: { presets: [], user: { mode: 'byok', provider: 'gemini', model: 'gemini-4-hydrogen' }, defaults: {}, models: {} },
		api: async () => ( { models: [] } ),
	} );
	paidChips[ 0 ].listeners.click();
	assert.equal( ctrl4.payload().provider, 'openai_compat' );
	assert.equal( ctrl4.payload().base_url, 'https://api.openai.com/v1' );
	assert.equal( keyLink4.href, 'https://platform.openai.com/api-keys' );
	paidChips[ 1 ].listeners.click();
	assert.equal( ctrl4.payload().provider, 'anthropic' );
	assert.equal( keyLink4.href, 'https://console.anthropic.com/settings/keys' );
} );

test( 'mountAi keeps gemini_paid chip active and syncs aria-pressed', async () => {
	const win = loadBrowserScript( 'wp-content/plugins/unfold/assets/js/portal.js' );
	const mountAi = win.UnfoldPortalHelpers.mountAi;
	const makeEl = () => ( {
		value: '',
		hidden: false,
		innerHTML: '',
		textContent: '',
		placeholder: '',
		listeners: {},
		addEventListener( ev, fn ) { ( this.listeners[ ev ] = this.listeners[ ev ] || [] ).push( fn ); },
		trigger( ev ) { ( this.listeners[ ev ] || [] ).forEach( fn => fn() ); },
		focus() {},
	} );
	const makeChip = ( attr, id ) => {
		const attrs = { [ attr ]: id };
		const classes = new Set();
		return {
			listeners: {},
			classList: {
				toggle( cls, on ) { if ( on ) classes.add( cls ); else classes.delete( cls ); },
				contains( cls ) { return classes.has( cls ); },
			},
			getAttribute: k => attrs[ k ] ?? null,
			setAttribute( k, v ) { attrs[ k ] = v; },
			addEventListener( ev, fn ) { this.listeners[ ev ] = fn; },
		};
	};
	const freeGemini = makeChip( 'data-uf-free-api', 'gemini' );
	const paidGemini = makeChip( 'data-uf-paid-api', 'gemini_paid' );
	const provEl = makeEl();
	provEl.value = 'gemini';
	const host = {
		innerHTML: '',
		querySelector( sel ) {
			return {
				'[data-uf-ai-byok]': makeEl(),
				'[data-uf-gemini-guide]': makeEl(),
				'[data-uf-groq-guide]': makeEl(),
				'[data-uf-api-key-link]': makeEl(),
				'[data-uf-ai-img-note]': makeEl(),
				'[data-uf-ai-provider]': provEl,
				'[data-uf-ai-model-select]': makeEl(),
				'[data-uf-ai-model-custom]': makeEl(),
				'[data-uf-ai-url-row]': makeEl(),
				'[data-uf-ai-url]': makeEl(),
				'[data-uf-ai-key]': makeEl(),
				'[data-uf-ai-status]': makeEl(),
				'[data-uf-ai-clear]': makeEl(),
				'[data-uf-ai-msg]': makeEl(),
				'[data-uf-ai-refresh]': makeEl(),
				'[data-uf-ai-save]': makeEl(),
			}[ sel ] || null;
		},
		querySelectorAll( sel ) {
			if ( sel === '[data-uf-free-api]' ) return [ freeGemini ];
			if ( sel === '[data-uf-paid-api]' ) return [ paidGemini ];
			if ( sel === '[data-uf-free-api], [data-uf-paid-api]' ) return [ freeGemini, paidGemini ];
			return [];
		},
	};
	mountAi( host, {
		ai: { presets: [], user: { mode: 'byok', provider: 'gemini', model: 'gemini-4-hydrogen' }, defaults: {}, models: {} },
		api: async () => ( { models: [] } ),
	} );
	paidGemini.listeners.click();
	assert.equal( paidGemini.classList.contains( 'is-active' ), true );
	assert.equal( paidGemini.getAttribute( 'aria-pressed' ), 'true' );
	assert.equal( freeGemini.classList.contains( 'is-active' ), false );
	assert.equal( freeGemini.getAttribute( 'aria-pressed' ), 'false' );
} );

test( 'Templates mount with unique per-instance IDs and toggle aria-pressed on preset buttons', () => {
	const code = fs.readFileSync( new URL( '../../wp-content/plugins/unfold/assets/js/templates.js', import.meta.url ), 'utf8' );
	const sandbox = { window: {}, document: { querySelectorAll: () => [] }, ResizeObserver: class { observe() {} disconnect() {} } };
	vm.runInNewContext( code, sandbox );
	const T = sandbox.window.UnfoldTemplates;

	const createHost = () => {
		const els = {};
		const presetBtns = [ 'orig', 'wild', 'sleepy', 'windup' ].map( p => {
			const attrs = { 'aria-pressed': 'false' };
			const classes = new Set();
			return {
				dataset: { p },
				attrs,
				listeners: {},
				classList: {
					toggle( c, on ) { if ( on ) classes.add( c ); else classes.delete( c ); },
					remove( c ) { classes.delete( c ); },
				},
				setAttribute( k, v ) { attrs[ k ] = v; },
				getAttribute( k ) { return attrs[ k ]; },
				addEventListener( ev, fn ) { this.listeners[ ev ] = fn; },
			};
		} );
		const makeSubEl = () => ( {
			value: '',
			textContent: '',
			innerHTML: '',
			clientWidth: 0,
			classList: { add() {}, remove() {}, toggle() {} },
			addEventListener() {},
			setAttribute() {},
		} );
		return {
			presetBtns,
			host: {
				innerHTML: '',
				querySelector: sel => ( els[ sel ] = els[ sel ] || makeSubEl() ),
				querySelectorAll: sel => ( sel.endsWith( 'sp button' ) ? presetBtns : [] ),
			},
		};
	};

	const m1 = createHost();
	const m2 = createHost();
	const stop1 = T.mount( m1.host, 'speed_loop', { inputs: {}, streams: [] } );
	const stop2 = T.mount( m2.host, 'speed_loop', { inputs: {}, streams: [] } );

	const id1 = ( m1.host.innerHTML.match( /id="([^"]+skp)"/ ) || [] )[ 1 ];
	const id2 = ( m2.host.innerHTML.match( /id="([^"]+skp)"/ ) || [] )[ 1 ];
	assert.ok( id1 && id2, 'Expected prefixed range input IDs' );
	assert.notEqual( id1, id2, 'Separate mounts must generate unique IDs' );

	assert.equal( m1.presetBtns[ 0 ].getAttribute( 'aria-pressed' ), 'true' );
	assert.equal( m1.presetBtns[ 1 ].getAttribute( 'aria-pressed' ), 'false' );
	m1.presetBtns[ 1 ].listeners.click();
	assert.equal( m1.presetBtns[ 0 ].getAttribute( 'aria-pressed' ), 'false' );
	assert.equal( m1.presetBtns[ 1 ].getAttribute( 'aria-pressed' ), 'true' );
	stop1();
	stop2();
} );

test( 'Plotly CSV spec uses Unfold colorway, subtle grid, and hover modeBar configuration', () => {
	const src = fs.readFileSync( new URL( '../../wp-content/plugins/unfold/assets/js/project.js', import.meta.url ), 'utf8' );
	const win = loadBrowserScript( 'wp-content/plugins/unfold/assets/js/project.js' );
	const spec = win.UnfoldCsvPlot.buildPlotSpec( 't,v\n0,0.1\n1,0.5\n', [ 't', 'v' ], { t: 's', v: 'm/s' }, 640 );
	assert.deepEqual( Array.from( spec.layout.colorway ), [ '#087567', '#D9480F', '#5B5BD6', '#B54708', '#0E7490', '#7A2E8E' ] );
	assert.equal( spec.layout.xaxis.gridcolor, '#E6EBEF' );
	assert.equal( spec.layout.yaxis.gridcolor, '#E6EBEF' );
	assert.equal( spec.layout.height, 340 );
	assert.match( src, /displayModeBar:\s*'hover'/ );
	assert.match( src, /modeBarButtonsToRemove:/ );
} );
