/** Instructor portal: accept / return decision, team role confirmation, table filters, and 30-day chart. */
( function () {
	'use strict';
	var C = window.UNFOLD_PORTAL;
	function parseJsonResponse( r ) {
		return r.text().then( function ( t ) {
			var j = null;
			try { j = t ? JSON.parse( t ) : null; } catch {}
			if ( ! r.ok ) throw new Error( ( j && j.message ) || 'Failed (' + r.status + ')' );
			return j;
		} );
	}
	function esc( s ) { return String( s == null ? '' : s ).replace( /[&<>"]/g, function ( c ) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ c ]; } ); }

	function showInlineConfirm( host, msgText, yesText, onYes, onNo ) {
		if ( typeof document.createElement !== 'function' || ! host || ! host.appendChild ) {
			onYes();
			return;
		}
		var prev = host.querySelector( '.uf-confirm' );
		if ( prev ) prev.remove();
		var box = document.createElement( 'div' );
		box.className = 'uf-confirm';
		box.setAttribute( 'role', 'alertdialog' );
		box.setAttribute( 'aria-modal', 'true' );
		box.setAttribute( 'aria-live', 'assertive' );
		var p = document.createElement( 'p' );
		p.textContent = msgText;
		var acts = document.createElement( 'p' );
		acts.className = 'uf-actions';
		var yes = document.createElement( 'button' );
		yes.type = 'button';
		yes.className = 'uf-btn uf-btn--small';
		yes.textContent = yesText;
		var no = document.createElement( 'button' );
		no.type = 'button';
		no.className = 'uf-btn uf-btn--small uf-btn--ghost';
		no.textContent = 'Cancel';
		acts.appendChild( yes );
		acts.appendChild( no );
		box.appendChild( p );
		box.appendChild( acts );
		host.appendChild( box );
		function cleanup() {
			box.remove();
			document.removeEventListener( 'keydown', onKey );
		}
		function onKey( ev ) {
			if ( ev.key === 'Escape' ) { cleanup(); if ( onNo ) onNo(); }
		}
		document.addEventListener( 'keydown', onKey );
		yes.addEventListener( 'click', function () { cleanup(); onYes(); } );
		no.addEventListener( 'click', function () { cleanup(); if ( onNo ) onNo(); } );
		yes.focus();
	}

	/* ------------------------------------------------------------------
	 * Decision form
	 * ---------------------------------------------------------------- */
	var form = document.querySelector( '[data-uf-decision]' );
	if ( C && form ) {
		var msg = form.querySelector( '.uf-decision-msg' ), last = null;
		form.querySelectorAll( 'button[name=decision]' ).forEach( function ( b ) { b.addEventListener( 'click', function () { last = b.value; } ); } );
		form.addEventListener( 'submit', function ( e ) {
			e.preventDefault();
			var decision = ( e.submitter && e.submitter.value ) || last;
			var note = form.note.value.trim();
			if ( ( decision === 'changes' || decision === 'unpublish' ) && ! note ) {
				msg.textContent = 'Write a note so the owner knows what to change.';
				form.note.focus();
				return;
			}
			function sendDecision() {
				form.querySelectorAll( 'button' ).forEach( function ( b ) { b.disabled = true; } );
				msg.textContent = 'Saving…';
				fetch( C.rest + '/projects/' + form.getAttribute( 'data-uf-decision' ) + '/review', {
					method: 'POST', credentials: 'same-origin',
					headers: { 'Content-Type': 'application/json', 'X-WP-Nonce': C.nonce },
					body: JSON.stringify( { decision: decision, note: note } ),
				} ).then( parseJsonResponse )
					.then( function () {
						var doneMsg = decision === 'approve' ? 'Accepted and published.' : ( decision === 'unpublish' ? 'Taken offline and returned with notes.' : 'Returned with notes.' );
						if ( typeof document.createElement === 'function' && ( C.nextReviewUrl || C.queueUrl ) ) {
							msg.innerHTML = esc( doneMsg ) + ' <span class="uf-decision-next">'
								+ ( C.nextReviewUrl ? '<a class="uf-btn uf-btn--small" href="' + esc( C.nextReviewUrl ) + '">Next waiting project →</a> ' : '' )
								+ ( C.queueUrl ? '<a class="uf-btn uf-btn--small uf-btn--ghost" href="' + esc( C.queueUrl ) + '">Back to queue</a>' : '' )
								+ '</span>';
							var card = form.closest ? form.closest( '.uf-review-card' ) : null;
							var badge = card ? card.querySelector( '.uf-state' ) : null;
							if ( badge ) {
								badge.className = 'uf-state uf-state--' + ( decision === 'approve' ? 'approved' : 'changes' );
								badge.textContent = decision === 'approve' ? 'Published' : 'Returned with notes';
							}
						} else {
							msg.textContent = doneMsg;
							setTimeout( function () { location.reload(); }, 700 );
						}
					} )
					.catch( function ( err ) { msg.textContent = err.message; form.querySelectorAll( 'button' ).forEach( function ( b ) { b.disabled = false; } ); } );
			}
			if ( ( decision === 'approve' || decision === 'unpublish' ) && typeof document.createElement === 'function' && form.appendChild ) {
				var prompt = decision === 'approve' ? 'Publish this project live on the public site?' : 'Take this live project offline and return it with notes?';
				var yesLbl = decision === 'approve' ? 'Accept & publish' : 'Take offline';
				showInlineConfirm( form, prompt, yesLbl, sendDecision, function () {
					var btn = e.submitter || form.querySelector( 'button[value="' + decision + '"]' );
					if ( btn ) btn.focus();
				} );
				return;
			}
			sendDecision();
		} );
	}

	/* ------------------------------------------------------------------
	 * Reviewer assignment (Lead Instructor / Admin)
	 * ---------------------------------------------------------------- */
	var assignForm = document.querySelector( '[data-uf-assign]' );
	if ( C && assignForm ) {
		var assignMsg = assignForm.querySelector( '.uf-assign-msg' );
		assignForm.addEventListener( 'submit', function ( e ) {
			e.preventDefault();
			var btn = assignForm.querySelector( 'button[type=submit]' );
			if ( btn ) btn.disabled = true;
			if ( assignMsg ) assignMsg.textContent = 'Updating…';
			fetch( C.rest + '/projects/' + assignForm.getAttribute( 'data-uf-assign' ) + '/reviewer', {
				method: 'POST', credentials: 'same-origin',
				headers: { 'Content-Type': 'application/json', 'X-WP-Nonce': C.nonce },
				body: JSON.stringify( { reviewer_id: +assignForm.reviewer_id.value || 0 } ),
			} ).then( parseJsonResponse )
				.then( function () { if ( assignMsg ) assignMsg.textContent = 'Reviewer updated.'; setTimeout( function () { location.reload(); }, 500 ); } )
				.catch( function ( err ) { if ( assignMsg ) assignMsg.textContent = err.message; if ( btn ) btn.disabled = false; } );
		} );
	}

	/* ------------------------------------------------------------------
	 * Team & role delegation (Lead Instructor / Admin)
	 * ---------------------------------------------------------------- */
	document.querySelectorAll( '[data-uf-role-select]' ).forEach( function ( sel ) {
		var prev = sel.value;
		sel.addEventListener( 'change', function () {
			if ( ! C ) return;
			var row = sel.closest( 'td' );
			var rmsg = row ? row.querySelector( '.uf-role-msg' ) : null;
			var nextVal = sel.value;
			function applyRole() {
				sel.disabled = true;
				if ( rmsg ) rmsg.textContent = 'Saving…';
				fetch( C.rest + '/team/role', {
					method: 'POST', credentials: 'same-origin',
					headers: { 'Content-Type': 'application/json', 'X-WP-Nonce': C.nonce },
					body: JSON.stringify( { user_id: +sel.getAttribute( 'data-user-id' ), role: nextVal } ),
				} ).then( parseJsonResponse )
					.then( function () { prev = nextVal; if ( rmsg ) rmsg.textContent = 'Saved'; setTimeout( function () { location.reload(); }, 400 ); } )
					.catch( function ( err ) { sel.value = prev; sel.disabled = false; if ( rmsg ) rmsg.textContent = err.message; } );
			}
			if ( typeof document.createElement === 'function' && row && row.appendChild ) {
				var who = sel.getAttribute( 'data-user-name' ) || 'this user';
				var label = ( sel.options && sel.selectedIndex >= 0 ) ? sel.options[ sel.selectedIndex ].text : nextVal;
				showInlineConfirm( row, 'Change role for ' + who + ' to ' + label + '?', 'Confirm role', applyRole, function () {
					sel.value = prev;
					sel.focus();
				} );
				return;
			}
			applyRole();
		} );
	} );

	/* ------------------------------------------------------------------
	 * Table search & filter (All projects / Team & roles)
	 * ---------------------------------------------------------------- */
	document.querySelectorAll( '[data-uf-table-tools]' ).forEach( function ( bar ) {
		var key = bar.getAttribute( 'data-uf-table-tools' );
		var tbl = document.querySelector( '[data-uf-filter-table="' + key + '"]' );
		if ( ! tbl ) return;
		var searchEl = bar.querySelector( '[data-uf-table-search]' );
		var filterEl = bar.querySelector( '[data-uf-table-filter]' );
		var countEl = bar.querySelector( '[data-uf-table-count]' );
		var rows = Array.prototype.slice.call( tbl.querySelectorAll( 'tbody tr' ) );
		function apply() {
			var q = searchEl ? searchEl.value.trim().toLowerCase() : '';
			var f = filterEl ? filterEl.value : '';
			var shown = 0;
			rows.forEach( function ( tr ) {
				var fv = tr.getAttribute( 'data-uf-filter-val' ) || '';
				var sv = tr.getAttribute( 'data-uf-search-val' ) || '';
				var ok = ( ! f || fv === f ) && ( ! q || sv.indexOf( q ) !== -1 );
				tr.hidden = ! ok;
				if ( ok ) shown++;
			} );
			if ( countEl ) countEl.textContent = shown + ' of ' + rows.length;
		}
		if ( searchEl ) searchEl.addEventListener( 'input', apply );
		if ( filterEl ) filterEl.addEventListener( 'change', apply );
		apply();
	} );

	/* ------------------------------------------------------------------
	 * Line chart: views and simulation uses per day
	 * ---------------------------------------------------------------- */
	var host = document.querySelector( '[data-uf-linechart]' );
	if ( ! host ) return;
	var data;
	try { data = JSON.parse( host.getAttribute( 'data-uf-linechart' ) ); } catch { return; }
	var SERIES = [
		{ key: 'view', name: 'Page views', color: '#087567' },
		{ key: 'sim', name: 'Simulation uses', color: '#C27A00' },
	];
	var NS = 'http://www.w3.org/2000/svg';
	function s( tag, attrs ) { var e = document.createElementNS( NS, tag ); Object.keys( attrs ).forEach( function ( k ) { e.setAttribute( k, attrs[ k ] ); } ); return e; }
	function fmtDay( d ) { return new Date( d + 'T00:00:00Z' ).toLocaleDateString( undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' } ); }

	function draw() {
		if ( ! Array.isArray( data ) || ! data.length ) return;
		host.innerHTML = '';
		var W = host.clientWidth, H = Math.max( 220, Math.min( 320, Math.round( W * 0.36 ) ) );
		if ( W < 100 ) return;
		var L = 40, R = W < 520 ? 16 : 110, T = 16, B = 28, w = Math.max( 40, W - L - R ), h = H - T - B;
		var max = Math.max( 4, Math.max.apply( null, data.map( function ( d ) { return Math.max( d.view, d.sim ); } ) ) );
		var step = Math.pow( 10, Math.floor( Math.log10( max / 4 ) ) ) || 1;
		while ( max / step > 5 ) step *= 2;
		var top = Math.ceil( max / step ) * step;
		var X = function ( i ) { return L + ( data.length === 1 ? w / 2 : i * w / ( data.length - 1 ) ); };
		var Y = function ( v ) { return T + h - ( v / top ) * h; };

		var svg = s( 'svg', { width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, role: 'img', tabindex: '0', 'aria-label': 'Daily page views and simulation uses over the last 30 days. Use Left and Right arrow keys to inspect daily values.' } );
		// Recessive grid and axis labels.
		for ( var v = 0; v <= top; v += step ) {
			svg.appendChild( s( 'line', { x1: L, x2: L + w, y1: Y( v ), y2: Y( v ), stroke: v === 0 ? '#9ca3af' : '#eef0f3', 'stroke-width': 1 } ) );
			var t = s( 'text', { x: L - 8, y: Y( v ) + 4, 'text-anchor': 'end', 'font-size': 11, fill: '#6b7280' } );
			t.textContent = v; svg.appendChild( t );
		}
		[ 0, Math.floor( ( data.length - 1 ) / 2 ), data.length - 1 ].forEach( function ( i ) {
			var t = s( 'text', { x: X( i ), y: H - 8, 'text-anchor': i === 0 ? 'start' : i === data.length - 1 ? 'end' : 'middle', 'font-size': 11, fill: '#6b7280' } );
			t.textContent = fmtDay( data[ i ].date ); svg.appendChild( t );
		} );
		// Lines + direct labels at the end.
		SERIES.forEach( function ( sr ) {
			var d = data.map( function ( p, i ) { return ( i ? 'L' : 'M' ) + X( i ).toFixed( 1 ) + ' ' + Y( p[ sr.key ] ).toFixed( 1 ); } ).join( ' ' );
			svg.appendChild( s( 'path', { d: d, fill: 'none', stroke: sr.color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' } ) );
			if ( W >= 520 ) {
				var lastV = data[ data.length - 1 ][ sr.key ];
				var lbl = s( 'text', { x: L + w + 8, y: Y( lastV ) + 4, 'font-size': 12, fill: '#374151' } );
				lbl.textContent = sr.name; svg.appendChild( lbl );
			}
		} );
		// Hover / keyboard / touch layer: crosshair + markers + tooltip.
		var cross = s( 'line', { y1: T, y2: T + h, stroke: '#9ca3af', 'stroke-width': 1, visibility: 'hidden' } );
		svg.appendChild( cross );
		var dots = SERIES.map( function ( sr ) { var c = s( 'circle', { r: 4.5, fill: sr.color, stroke: '#fff', 'stroke-width': 2, visibility: 'hidden' } ); svg.appendChild( c ); return c; } );
		var hit = s( 'rect', { x: L, y: T, width: w, height: h, fill: 'transparent' } );
		svg.appendChild( hit );
		host.appendChild( svg );
		var tip = document.createElement( 'div' );
		tip.className = 'uf-tooltip'; tip.hidden = true; tip.setAttribute( 'aria-live', 'polite' );
		host.appendChild( tip );
		var activeIdx = data.length - 1;

		function showIndex( i ) {
			i = Math.max( 0, Math.min( data.length - 1, i ) );
			activeIdx = i;
			var px = X( i );
			cross.setAttribute( 'x1', px ); cross.setAttribute( 'x2', px ); cross.setAttribute( 'visibility', 'visible' );
			SERIES.forEach( function ( sr, k ) { dots[ k ].setAttribute( 'cx', px ); dots[ k ].setAttribute( 'cy', Y( data[ i ][ sr.key ] ) ); dots[ k ].setAttribute( 'visibility', 'visible' ); } );
			tip.innerHTML = '<strong>' + esc( fmtDay( data[ i ].date ) ) + '</strong>' + SERIES.map( function ( sr ) {
				return '<span><i style="background:' + esc( sr.color ) + '"></i>' + esc( sr.name ) + ': ' + esc( data[ i ][ sr.key ] ) + '</span>';
			} ).join( '' );
			tip.hidden = false;
			var tipW = Math.min( 170, Math.max( 120, W - 16 ) );
			var left = px + 12;
			if ( left + tipW > W - 8 ) left = px - tipW - 12;
			left = Math.max( 8, Math.min( W - tipW - 8, left ) );
			tip.style.left = left + 'px'; tip.style.top = T + 'px';
		}
		function show( clientX ) {
			var r = svg.getBoundingClientRect(), x = clientX - r.left;
			var i = Math.round( ( x - L ) / ( w / Math.max( 1, data.length - 1 ) ) );
			showIndex( i );
		}
		function hide() { cross.setAttribute( 'visibility', 'hidden' ); dots.forEach( function ( d ) { d.setAttribute( 'visibility', 'hidden' ); } ); tip.hidden = true; }
		hit.addEventListener( 'pointermove', function ( e ) { show( e.clientX ); } );
		hit.addEventListener( 'pointerdown', function ( e ) { show( e.clientX ); } );
		hit.addEventListener( 'pointerleave', hide );
		svg.addEventListener( 'focus', function () { showIndex( activeIdx ); } );
		svg.addEventListener( 'blur', hide );
		svg.addEventListener( 'keydown', function ( e ) {
			if ( e.key === 'ArrowLeft' ) { e.preventDefault(); showIndex( activeIdx - 1 ); }
			else if ( e.key === 'ArrowRight' ) { e.preventDefault(); showIndex( activeIdx + 1 ); }
			else if ( e.key === 'Home' ) { e.preventDefault(); showIndex( 0 ); }
			else if ( e.key === 'End' ) { e.preventDefault(); showIndex( data.length - 1 ); }
			else if ( e.key === 'Escape' ) { hide(); }
		} );

		// Legend (always present for two series).
		var lg = document.createElement( 'ul' );
		lg.className = 'uf-legend-row';
		lg.innerHTML = SERIES.map( function ( sr ) { return '<li><span class="uf-swatch uf-swatch--line" style="background:' + sr.color + '" aria-hidden="true"></span>' + sr.name + '</li>'; } ).join( '' );
		host.insertBefore( lg, svg );
	}
	draw();
	var rt; window.addEventListener( 'resize', function () { clearTimeout( rt ); rt = setTimeout( draw, 120 ); } );
} )();
