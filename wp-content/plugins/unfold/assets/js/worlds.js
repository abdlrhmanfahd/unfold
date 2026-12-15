/**
 * Instructor portal, "3D worlds" tab: create a world, upload raw QCar 2 recordings (chunked),
 * follow the worker's progress, open the 3D simulation.
 */
( function () {
	'use strict';
	const C = window.UNFOLD_WORLDS;
	const root = document.querySelector( '[data-ufw-list]' );
	if ( ! C || ! root ) return;

	function api( method, path, body, raw, signal ) {
		const opts = { method, credentials: 'same-origin', headers: { 'X-WP-Nonce': C.nonce } };
		if ( signal ) opts.signal = signal;
		if ( raw ) { opts.body = body; opts.headers[ 'Content-Type' ] = 'application/octet-stream'; }
		else if ( body !== undefined ) { opts.body = JSON.stringify( body ); opts.headers[ 'Content-Type' ] = 'application/json'; }
		return fetch( C.rest + path, opts ).then( r => r.text().then( t => {
			let j = null; try { j = t ? JSON.parse( t ) : null; } catch {}
			if ( ! r.ok ) throw new Error( ( j && j.message ) || 'Request failed (' + r.status + ')' );
			return j;
		} ) );
	}
	const esc = s => String( s == null ? '' : s ).replace( /[&<>"']/g, c => ( { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ c ] ) );
	const gb = n => n >= 1073741824 ? ( n / 1073741824 ).toFixed( 2 ) + ' GB' : ( n / 1048576 ).toFixed( 0 ) + ' MB';
	const STATE = { queued: 'Waiting', processing: 'Building', ready: 'Ready', failed: 'Failed' };
	const STAGE = { queued: 'Waiting for the worker', unpacking: 'Unpacking the recording', mapping: 'Building the 3D map', frames: 'Preparing camera frames', scans: 'Preparing LiDAR scans', plan: 'Drawing the floor plan', colour: 'Colouring the map from the camera', '3D model': 'Building the clean 3D model', linking: 'Matching it with the other recordings', merging: 'Merging aligned recordings into one 3D map', placing: 'Placing it in the world', ready: 'Ready' };

	let worlds = [], uploads = {}, uploadPct = {}, uploadAbort = {}, notice = null, pendingAction = null, workerSeen = C.workerSeen || 0, clockSkew = Date.now() / 1000 - ( Number( C.now ) || Date.now() / 1000 ), loadSeq = 0;

	const showNotice = ( text, type ) => { notice = text ? { text, type: type || 'err' } : null; render(); };

	// Destructive actions live behind a "⋯" menu so they cannot be hit by accident.
	// "⋯" menus: put destructive actions (class ufw-x without --plain, e.g. Delete) last, after a divider.
	const more = ( label, items ) => '<details class="ufw-more"><summary aria-label="' + label + '" title="' + label + '">⋯</summary><div class="ufw-menu">' + items + '</div></details>';

	// "62% · 4:10 so far · about 3 min left" (the estimate assumes the rest goes at the pace so far)
	function timing( started, pct ) {
		const el = Math.max( 0, Date.now() / 1000 - clockSkew - started ), mmss = s => Math.floor( s / 60 ) + ':' + String( Math.floor( s % 60 ) ).padStart( 2, '0' );
		let t = pct + '% · ' + mmss( el ) + ' so far';
		if ( pct >= 5 && pct < 100 && el > 20 ) t += ' · about ' + Math.max( 1, Math.round( el * ( 100 - pct ) / pct / 60 ) ) + ' min left';
		return t;
	}
	setInterval( () => {
		if ( document.hidden ) return;
		root.querySelectorAll( '[data-started]' ).forEach( s => { s.textContent = timing( +s.dataset.started, +s.dataset.pct ); } );
	}, 1000 );

	function driveRow( d ) {
		const s = d.summary || {};
		let meta = '';
		if ( d.state === 'ready' ) {
			meta = [ s.duration_s ? Math.round( s.duration_s ) + ' s drive' : '', s.path_length_m ? s.path_length_m.toFixed( 0 ) + ' m driven' : '', s.map_points ? ( s.map_points / 1e6 ).toFixed( 1 ) + 'M map points' : '' ].filter( Boolean ).join( ' · ' );
			if ( d.placement === 'matched' && s.link ) meta += ' · <span class="ufw-ok">Placed: ' + Math.round( s.link.shared_wall_m ) + ' m of wall match the recordings before it</span>';
			else if ( d.placement === 'unaligned' ) meta += ' · <span class="ufw-warn">Not placed: no area shared with the other recordings was found</span>';
		}
		else if ( d.state === 'failed' ) meta = '<span class="ufw-err">' + esc( d.error || 'Something went wrong.' ) + '</span>';
		else {
			const stg = ( d.progress && d.progress.stage ) || 'queued';
			meta = esc( STAGE[ stg ] || stg );
			if ( d.state === 'processing' && d.started ) meta += ' · <span data-started="' + esc( d.started ) + '" data-pct="' + esc( d.progress ? d.progress.pct : 0 ) + '">' + timing( d.started, d.progress ? d.progress.pct : 0 ) + '</span>';
		}
		const pct = d.progress ? Math.max( 0, Math.min( 100, Number( d.progress.pct ) || 0 ) ) : 0;
		return '<div class="ufw-drive"><span class="ufw-drive-name">' + esc( d.name ) + '</span>'
			+ '<span>' + ( d.state === 'failed' ? '<button type="button" class="ufw-btn ufw-btn--ghost" data-retry="' + esc( d.id ) + '">Try again</button> ' : '' )
			+ '<span class="ufw-pill ufw-pill--' + esc( d.state ) + '">' + esc( STATE[ d.state ] || d.state ) + '</span>'
			+ ( d.state !== 'processing' ? more( 'Recording options', '<button type="button" class="ufw-x ufw-x--plain" data-rename="drives/' + esc( d.id ) + '" data-name="' + esc( d.name ) + '">Rename recording</button><button type="button" class="ufw-x" data-del-drive="' + esc( d.id ) + '" data-name="' + esc( d.name ) + '">Delete recording</button>' ) : '' ) + '</span>'
			+ '<span class="ufw-drive-meta">' + meta + '</span>'
			+ ( d.state === 'processing' || d.state === 'queued' ? '<span class="ufw-bar-prog"><i style="width:' + pct + '%"></i></span>' : '' )
			+ '</div>';
	}

	function card( w ) {
		const drives = w.drives || [];
		const ready = drives.filter( d => d.state === 'ready' ).length;
		const up = uploads[ w.id ];
		const upPct = Math.max( 0, Math.min( 100, Number( uploadPct[ w.id ] ) || 0 ) );
		const busy = drives.some( d => d.state === 'queued' || d.state === 'processing' );
		const seen = Math.max( workerSeen, ...drives.map( d => ( d.progress && d.progress.at ) || 0 ) );
		const idle = Date.now() / 1000 - clockSkew - seen > 60;
		const placedReady = drives.filter( d => d.state === 'ready' && d.placement !== 'unaligned' ).length;
		const pend = pendingAction && pendingAction.worldId === w.id ? pendingAction : null;
		const pendHtml = ! pend ? '' : ( pend.kind === 'rename'
			? '<form class="ufw-note" data-rename-form style="display:flex;flex-wrap:wrap;gap:.5rem;align-items:center"><label style="font-weight:600">New name <input type="text" name="ufw-rename-val" maxlength="60" value="' + esc( pend.name ) + '" required style="min-width:180px;padding:.35rem .6rem;border:1px solid var(--line2);border-radius:8px;font:inherit"></label><button type="submit" class="ufw-btn ufw-btn--go">Save</button><button type="button" class="ufw-btn ufw-btn--ghost" data-confirm-cancel>Cancel</button></form>'
			: '<div class="ufw-note ufw-note--warn" role="alert" style="display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;justify-content:space-between"><span>' + esc( pend.message ) + '</span><span style="display:inline-flex;gap:.4rem"><button type="button" class="ufw-btn ufw-btn--go" data-confirm-ok>Confirm</button><button type="button" class="ufw-btn ufw-btn--ghost" data-confirm-cancel>Cancel</button></span></div>' );
		return '<article class="ufw-card" data-world="' + esc( w.id ) + '"><div class="ufw-card-head"><h3>' + esc( w.name ) + '</h3><div class="ufw-card-actions">'
			+ '<label class="ufw-btn ufw-btn--ghost"' + ( up ? ' aria-disabled="true"' : '' ) + '>Add a recording<input type="file" accept=".zip" class="screen-reader-text" data-upload="' + esc( w.id ) + '"' + ( up ? ' disabled' : '' ) + '></label>'
			+ ( placedReady > 1 && ! busy ? '<button type="button" class="ufw-btn ufw-btn--ghost" data-merge="' + esc( w.id ) + '"' + ( w.mergePending ? ' disabled' : '' ) + '>' + ( w.mergePending ? 'Merging…' : ( w.merged ? 'Rebuild merge' : 'Merge 3D maps' ) ) + '</button>' : '' )
			+ ( w.published ? '<a class="ufw-live" href="' + esc( w.url ) + '">On the site ↗</a>' : ( ready ? '<button type="button" class="ufw-btn ufw-btn--pub" data-publish="' + esc( w.id ) + '" data-name="' + esc( w.name ) + '">Publish</button>' : '' ) )
			+ ( ready ? '<a class="ufw-btn ufw-btn--go" href="' + esc( C.worldUrl.replace( '__ID__', w.id ) ) + '">Open 3D</a>' : '<button class="ufw-btn ufw-btn--go" type="button" disabled>Open 3D</button>' )
			+ more( 'World options', ( w.published ? '<button type="button" class="ufw-x ufw-x--plain" data-unpublish="' + esc( w.id ) + '">Remove from the site</button>' : '' ) + '<button type="button" class="ufw-x ufw-x--plain" data-rename="worlds/' + esc( w.id ) + '" data-world-id="' + esc( w.id ) + '" data-name="' + esc( w.name ) + '">Rename world</button><button type="button" class="ufw-x" data-del-world="' + esc( w.id ) + '" data-name="' + esc( w.name ) + '"' + ( drives.some( d => d.state === 'processing' ) || up ? ' disabled title="A recording is being built or uploaded"' : '' ) + '>Delete world</button>' )
			+ '</div></div>'
			+ pendHtml
			+ ( drives.length ? drives.map( driveRow ).join( '' ) : '<p class="ufw-note">Upload the ZIP of a session folder exactly as it comes off the car (with bag/bag_0.db3 inside).</p>' )
			+ ( up ? '<div class="ufw-note" style="display:grid;gap:.4rem"><div style="display:flex;align-items:center;justify-content:space-between;gap:.5rem;flex-wrap:wrap"><span data-upload-status>' + esc( up ) + '</span><button type="button" class="ufw-btn ufw-btn--ghost" data-cancel-upload="' + esc( w.id ) + '">Cancel upload</button></div><span class="ufw-bar-prog"><i data-upload-bar style="width:' + upPct + '%"></i></span></div>' : '' )
			+ ( ( busy || w.mergePending ) && idle ? '<p class="ufw-note ufw-note--warn">The 3D worker is not running on the lab computer, so recordings wait in line.</p>' : '' )
			+ ( w.mergePending ? '<p class="ufw-note">Merging aligned recordings into one unified 3D map, floor plan, and solid mesh…</p>' : '' )
			+ ( placedReady > 1 && w.merged && ! w.mergePending ? '<p class="ufw-note"><span class="ufw-ok">Unified 3D map merged</span> from ' + placedReady + ' recordings' + ( w.mergedSummary && w.mergedSummary.map_points ? ' (' + ( w.mergedSummary.map_points / 1e6 ).toFixed( 2 ) + 'M voxel points)' : '' ) + '.</p>' : '' )
			+ ( drives.length > 1 && ! w.merged && ! w.mergePending ? '<p class="ufw-note">Aligned recordings can be fused into one unified 3D map, floor plan, and solid mesh.</p>' : '' )
			+ '</article>';
	}

	function captureFocus() {
		const ae = document.activeElement;
		if ( ! ae || ( root.contains && ! root.contains( ae ) ) ) return null;
		if ( ae.name === 'ufw-name' ) return { type: 'new-name', value: ae.value, pos: ae.selectionStart };
		const cardEl = ae.closest && ae.closest( '[data-world]' );
		const wid = cardEl && cardEl.dataset ? cardEl.dataset.world : null;
		if ( ! wid ) return null;
		const attrs = [ 'data-merge', 'data-publish', 'data-unpublish', 'data-upload', 'data-cancel-upload', 'data-retry', 'data-rename', 'data-del-world', 'data-del-drive', 'data-confirm-ok', 'data-confirm-cancel' ];
		for ( const attr of attrs ) {
			if ( ae.hasAttribute && ae.hasAttribute( attr ) ) return { type: 'attr', wid, attr, val: ae.getAttribute( attr ) };
		}
		if ( ae.tagName === 'SUMMARY' ) return { type: 'summary', wid };
		return null;
	}

	function restoreFocus( saved ) {
		if ( ! saved || ! root.querySelector ) return;
		if ( saved.type === 'new-name' ) {
			const inp = root.querySelector( '[name="ufw-name"]' );
			if ( inp ) { inp.value = saved.value; inp.focus(); if ( saved.pos != null && inp.setSelectionRange ) inp.setSelectionRange( saved.pos, saved.pos ); }
			return;
		}
		const cardEl = root.querySelector( '[data-world="' + saved.wid + '"]' );
		if ( ! cardEl ) return;
		let target = null;
		if ( saved.type === 'attr' ) {
			target = cardEl.querySelector( '[' + saved.attr + '="' + saved.val + '"]' ) || cardEl.querySelector( '[' + saved.attr + ']' );
		} else if ( saved.type === 'summary' ) {
			target = cardEl.querySelector( '.ufw-more summary' );
		}
		if ( target && target.focus ) target.focus();
	}

	function render() {
		const saved = captureFocus();
		const noticeHtml = notice ? '<div class="ufw-note' + ( notice.type === 'err' ? ' ufw-note--warn' : '' ) + '" role="' + ( notice.type === 'err' ? 'alert' : 'status' ) + '" style="display:flex;align-items:center;justify-content:space-between;gap:.75rem;border:1px solid var(--line);border-radius:12px"><span class="' + ( notice.type === 'err' ? 'ufw-err' : 'ufw-ok' ) + '">' + esc( notice.text ) + '</span><button type="button" class="ufw-btn ufw-btn--ghost" data-dismiss-notice>Dismiss</button></div>' : '';
		root.innerHTML = noticeHtml + '<form class="ufw-new"><input name="ufw-name" maxlength="60" placeholder="Name a new world, like Lab building" aria-label="World name" required><button class="ufw-btn" type="submit">Create world</button></form>'
			+ ( worlds.length ? worlds.map( card ).join( '' ) : '<p class="ufw-empty">No worlds yet. A world is one place; add the car’s recordings of it and Unfold builds it in 3D.</p>' );
		restoreFocus( saved );
	}

	function load() {
		const seq = ++loadSeq;
		return api( 'GET', '/worlds' ).then( w => {
			if ( seq !== loadSeq ) return;
			worlds = w || [];
			render();
		} ).catch( e => {
			if ( seq !== loadSeq ) return;
			root.innerHTML = '<p class="ufw-err">' + esc( e.message ) + '</p>';
		} );
	}

	function upload( worldId, file ) {
		if ( ! /\.zip$/i.test( file.name ) ) { showNotice( 'Choose a .zip file.' ); return; }
		const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
		uploadAbort[ worldId ] = ctrl;
		uploadPct[ worldId ] = 0;
		uploads[ worldId ] = 'Starting upload…';
		notice = null;
		render();
		const signal = ctrl ? ctrl.signal : undefined;
		api( 'POST', '/worlds/' + worldId + '/uploads', { name: file.name, size: file.size }, false, signal ).then( s => {
			let offset = 0; const t0 = Date.now();
			const next = () => {
				if ( offset >= file.size ) {
					uploadPct[ worldId ] = 100;
					uploads[ worldId ] = 'Checking the recording…'; render();
					return api( 'POST', '/worlds/' + worldId + '/uploads/' + s.upload_id + '/complete', {}, false, signal );
				}
				return api( 'PUT', '/uploads/' + s.upload_id + '?offset=' + offset, file.slice( offset, Math.min( file.size, offset + s.chunk_bytes ) ), true, signal ).then( r => {
					if ( ! r || typeof r.received !== 'number' || r.received <= offset ) throw new Error( 'Upload stalled; please try again.' );
					offset = r.received;
					const pct = Math.max( 0, Math.min( 100, Math.round( offset / Math.max( 1, file.size ) * 100 ) ) );
					uploadPct[ worldId ] = pct;
					const rate = offset / Math.max( 0.1, ( Date.now() - t0 ) / 1000 );
					uploads[ worldId ] = 'Uploading ' + gb( offset ) + ' of ' + gb( file.size ) + ' (' + pct + '%) · about ' + Math.ceil( ( file.size - offset ) / rate / 60 ) + ' min left';
					const el = root.querySelector( '[data-world="' + worldId + '"] [data-upload-status]' );
					if ( el ) el.textContent = uploads[ worldId ];
					const bar = root.querySelector( '[data-world="' + worldId + '"] [data-upload-bar]' );
					if ( bar ) bar.style.width = pct + '%';
					return next();
				} );
			};
			return next();
		} ).then( () => { delete uploads[ worldId ]; delete uploadPct[ worldId ]; delete uploadAbort[ worldId ]; return load(); } )
			.catch( e => {
				const aborted = e && e.name === 'AbortError';
				delete uploads[ worldId ]; delete uploadPct[ worldId ]; delete uploadAbort[ worldId ];
				showNotice( aborted ? 'Upload cancelled.' : e.message, aborted ? 'ok' : 'err' );
			} );
	}

	root.addEventListener( 'submit', e => {
		e.preventDefault();
		if ( e.target.matches && e.target.matches( '[data-rename-form]' ) && pendingAction && pendingAction.kind === 'rename' ) {
			const inp = e.target.querySelector( '[name="ufw-rename-val"]' );
			const name = inp ? inp.value.trim() : '';
			const route = pendingAction.route;
			if ( ! name || name === pendingAction.name ) { pendingAction = null; render(); return; }
			pendingAction = null;
			api( 'POST', '/' + route + '/rename', { name } ).then( load ).catch( err => showNotice( err.message ) );
			return;
		}
		const nameInp = root.querySelector( '[name="ufw-name"]' );
		const name = nameInp ? nameInp.value.trim() : '';
		if ( ! name ) return;
		notice = null;
		api( 'POST', '/worlds', { name } ).then( load ).catch( err => showNotice( err.message ) );
	} );
	root.addEventListener( 'change', e => {
		const id = e.target.dataset && e.target.dataset.upload;
		if ( id && e.target.files[ 0 ] ) {
			const f = e.target.files[ 0 ];
			e.target.value = '';
			upload( +id, f );
		}
	} );
	document.addEventListener( 'click', e => {
		if ( root.querySelectorAll ) root.querySelectorAll( '.ufw-more[open]' ).forEach( m => { if ( ! m.contains( e.target ) ) m.removeAttribute( 'open' ); } );
	} );
	document.addEventListener( 'keydown', e => {
		if ( e.key !== 'Escape' || ! root.querySelectorAll ) return;
		root.querySelectorAll( '.ufw-more[open]' ).forEach( m => {
			m.removeAttribute( 'open' );
			const sum = m.querySelector( 'summary' );
			if ( sum ) sum.focus();
		} );
	} );
	root.addEventListener( 'click', e => {
		if ( e.target.closest( '[data-dismiss-notice]' ) ) { notice = null; render(); return; }
		if ( e.target.closest( '[data-confirm-cancel]' ) ) { pendingAction = null; render(); return; }
		if ( e.target.closest( '[data-confirm-ok]' ) && pendingAction ) {
			const act = pendingAction;
			pendingAction = null;
			if ( act.kind === 'publish' ) api( 'POST', '/worlds/' + act.worldId + '/publish', { on: true } ).then( load ).catch( err => showNotice( err.message ) );
			else if ( act.kind === 'del-world' ) api( 'DELETE', '/worlds/' + act.worldId ).then( load ).catch( err => showNotice( err.message ) );
			else if ( act.kind === 'del-drive' ) api( 'DELETE', '/drives/' + act.driveId ).then( load ).catch( err => showNotice( err.message ) );
			return;
		}
		const cu = e.target.closest( '[data-cancel-upload]' );
		if ( cu ) {
			const wid = +cu.dataset.cancelUpload;
			if ( uploadAbort[ wid ] ) uploadAbort[ wid ].abort();
			return;
		}
		const rn = e.target.closest( '[data-rename]' );
		if ( rn ) {
			const cardEl = rn.closest && rn.closest( '[data-world]' );
			const wid = +( rn.dataset.worldId || ( cardEl && cardEl.dataset.world ) || 0 );
			pendingAction = { kind: 'rename', worldId: wid, route: rn.dataset.rename, name: rn.dataset.name };
			render();
			const inp = root.querySelector( '[data-world="' + wid + '"] [name="ufw-rename-val"]' );
			if ( inp ) { inp.focus(); inp.select(); }
			return;
		}
		const pb = e.target.closest( '[data-publish]' ), up = e.target.closest( '[data-unpublish]' );
		if ( pb ) {
			const wid = +pb.dataset.publish;
			pendingAction = { kind: 'publish', worldId: wid, message: 'Publish this world? Everyone visiting the site will be able to open it.' };
			render();
			const ok = root.querySelector( '[data-world="' + wid + '"] [data-confirm-ok]' );
			if ( ok ) ok.focus();
			return;
		}
		if ( up ) {
			api( 'POST', '/worlds/' + up.dataset.unpublish + '/publish', { on: false } ).then( load ).catch( err => showNotice( err.message ) );
			return;
		}
		const mg = e.target.closest( '[data-merge]' );
		if ( mg && ! mg.disabled ) {
			api( 'POST', '/worlds/' + mg.dataset.merge + '/merge', { relink: true } ).then( load ).catch( err => showNotice( err.message ) );
			return;
		}
		const dw = e.target.closest( '[data-del-world]' ), dd = e.target.closest( '[data-del-drive]' );
		if ( dw && ! dw.disabled ) {
			const wid = +dw.dataset.delWorld;
			const w = worlds.find( x => x.id === wid ), n = w && w.drives ? w.drives.length : 0;
			pendingAction = { kind: 'del-world', worldId: wid, message: 'Delete the world “' + dw.dataset.name + '”' + ( n ? ' and its ' + n + ' recording' + ( n > 1 ? 's' : '' ) : '' ) + '? The uploaded files and the 3D are removed for good.' };
			render();
			const ok = root.querySelector( '[data-world="' + wid + '"] [data-confirm-ok]' );
			if ( ok ) ok.focus();
			return;
		}
		if ( dd ) {
			const cardEl = dd.closest && dd.closest( '[data-world]' );
			const wid = cardEl ? +cardEl.dataset.world : 0;
			pendingAction = { kind: 'del-drive', worldId: wid, driveId: dd.dataset.delDrive, message: 'Delete the recording “' + dd.dataset.name + '”? Its uploaded file and its 3D are removed for good.' };
			render();
			const ok = root.querySelector( '[data-world="' + wid + '"] [data-confirm-ok]' );
			if ( ok ) ok.focus();
			return;
		}
		const b = e.target.closest( '[data-retry]' );
		if ( b ) api( 'POST', '/drives/' + b.dataset.retry + '/retry', {} ).then( load ).catch( err => showNotice( err.message ) );
	} );

	load();
	// Follow the worker while something is building (and the tab is visible).
	setInterval( () => {
		if ( document.hidden || Object.keys( uploads ).length || pendingAction || ( root.querySelector && root.querySelector( '.ufw-more[open]' ) ) ) return;
		if ( worlds.some( w => w.mergePending || ( w.drives || [] ).some( d => d.state === 'queued' || d.state === 'processing' ) ) ) {
			const seq = ++loadSeq;
			api( 'GET', '/worlds' ).then( w => { if ( seq === loadSeq ) { worlds = w || []; render(); } } ).catch( () => {} );
		}
	}, 5000 );
}() );
