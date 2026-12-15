/* Home hero: the QCar 2 explorer with a card for the tapped part, and a halo of the newest
   projects and 3D worlds circling the car. The halo fades away as soon as the car unfolds
   (or a part is picked) and comes back when it is assembled again. */
( function () {
	'use strict';
	document.querySelectorAll( '[data-unfold-qcar-hero]' ).forEach( function ( stage ) {
		var card = stage.querySelector( '.uf-qhero-card' ), name = card.querySelector( 'h2' ), line = card.querySelector( 'p' );
		var car = window.UnfoldQCar.mount( stage, {
			onPick: function ( id ) {
				var hw = id && window.UnfoldQCar.HW[ id ];
				if ( ! hw ) { card.hidden = true; return; }
				name.textContent = hw.name;
				line.textContent = hw.plain;
				card.hidden = false;
			},
		} );
		card.querySelector( '.uf-qhero-x' ).addEventListener( 'click', function () { car.clear(); card.hidden = true; } );
		document.addEventListener( 'keydown', function ( e ) {
			if ( e.key === 'Escape' && ! card.hidden ) {
				var wasInside = card.contains( document.activeElement );
				car.clear();
				card.hidden = true;
				if ( wasInside ) {
					var gl = stage.querySelector( '.ufq-gl' );
					if ( gl ) gl.focus();
				}
			}
		} );
		halo( stage, car );
	} );

	function halo( stage, car ) {
		var items = [];
		try { items = JSON.parse( stage.getAttribute( 'data-halo' ) || '[]' ); } catch { items = []; }
		if ( ! items.length || ! car.screen ) return;
		var wrap = document.createElement( 'nav' );
		wrap.className = 'uf-halo';
		wrap.setAttribute( 'aria-label', 'Projects and 3D worlds' );
		var els = items.map( function ( it ) {
			var a = document.createElement( 'a' );
			a.className = 'uf-halo-pill uf-halo-pill--' + ( it.k === 'w' ? 'world' : 'project' );
			var u = typeof it.u === 'string' ? it.u.trim() : '';
			a.href = /^(https?:\/\/|\/)/i.test( u ) ? u : '#';
			a.title = it.n || '';
			var span = document.createElement( 'span' );
			span.className = 'uf-halo-txt';
			span.textContent = it.n || '';
			a.appendChild( span );
			wrap.appendChild( a );
			return a;
		} );
		stage.appendChild( wrap );

		var spin = 0, hover = false, shown = 1, last = performance.now(), raf = 0, alive = true;
		var still = window.matchMedia && window.matchMedia( '(prefers-reduced-motion: reduce)' ).matches;
		var metrics = { sw: 0, sh: 0, copy: null, hw: [], hh: [] };
		var cEl = stage.querySelector( '.uf-qhero-copy' );
		function measure() {
			metrics.sw = stage.clientWidth;
			metrics.sh = stage.clientHeight;
			if ( cEl && metrics.sw ) {
				var sr = stage.getBoundingClientRect(), cr = cEl.getBoundingClientRect();
				metrics.copy = { l: cr.left - sr.left, r: cr.right - sr.left, t: cr.top - sr.top, b: cr.bottom - sr.top };
			} else {
				metrics.copy = null;
			}
			for ( var i = 0; i < els.length; i++ ) {
				metrics.hw[ i ] = ( els[ i ].offsetWidth || 100 ) / 2 + 10;
				metrics.hh[ i ] = ( els[ i ].offsetHeight || 28 ) / 2 + 12;
			}
		}
		measure();
		var ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver( measure ) : null;
		if ( ro ) ro.observe( stage );
		if ( document.fonts && document.fonts.ready ) document.fonts.ready.then( measure ).catch( function () {} );

		wrap.addEventListener( 'pointerenter', function () { hover = true; } );
		wrap.addEventListener( 'pointerleave', function () { hover = false; } );
		wrap.addEventListener( 'focusin', function () { hover = true; } );
		wrap.addEventListener( 'focusout', function () { hover = false; } );

		function frame( now ) {
			if ( ! alive ) return;
			var dt = Math.min( 0.05, ( now - last ) / 1000 ); last = now;
			if ( ! document.hidden && metrics.sw && metrics.sh ) {
				if ( ! hover && ! still ) spin += dt * 0.12;
				// fade out as the car starts to unfold or a part is picked
				var want = ( car.progress() < 0.02 && ! car.picked() ) ? 1 : 0;
				if ( still ) shown = want;
				else shown += ( want - shown ) * Math.min( 1, dt * 6 );
				wrap.style.opacity = shown.toFixed( 3 );
				wrap.style.visibility = shown < 0.02 ? 'hidden' : 'visible';
				wrap.inert = shown < 0.02;
				wrap.setAttribute( 'aria-hidden', shown < 0.02 ? 'true' : 'false' );
				if ( shown > 0.01 ) {
					var copy = metrics.copy;
					// up to PER_RING names on one ring; more names add rings, a little wider and higher,
					// turning the other way, so any number of projects stays readable
					var narrow = metrics.sw < 700, n = els.length, PER_RING = narrow ? 7 : 10;
					var rings = Math.ceil( n / PER_RING );
					for ( var i = 0; i < n; i++ ) {
						var r = i % rings, k = Math.floor( i / rings ), inRing = Math.ceil( ( n - r ) / rings );
						var R = ( narrow ? 1.9 : 2.5 ) + r * ( narrow ? 0.45 : 0.6 ), Y = ( narrow ? 1.75 : 1.85 ) + r * 0.4;
						var a = ( r % 2 ? -spin : spin ) + k * 2 * Math.PI / inRing + r * 0.5, p = car.screen( Math.cos( a ) * R, Y, Math.sin( a ) * R );
						var c = car.screen( 0, Y, 0 );
						if ( ! p || ! c ) continue;
						var back = p.z > c.z;          // farther than the car's centre
						var el = els[ i ];
						var hw = metrics.hw[ i ] || 60;
						var px = Math.max( hw, Math.min( metrics.sw - hw, p.x ) );
						el.style.transform = 'translate(' + px.toFixed( 1 ) + 'px,' + p.y.toFixed( 1 ) + 'px) translate(-50%,-50%) scale(' + ( back ? 0.88 : 1 ) + ')';
						// passing under the headline or buttons: hide cleanly so copy stays legible
						var w2 = hw + 4, h2 = metrics.hh[ i ] || 26;
						var over = copy && px + w2 > copy.l && px - w2 < copy.r && p.y + h2 > copy.t && p.y - h2 < copy.b;
						el.style.opacity = over ? 0 : back ? 0.52 : 1;
						el.style.pointerEvents = over ? 'none' : '';
						el.style.zIndex = back ? 1 : 3;
						if ( over || shown < 0.02 ) {
							el.tabIndex = -1;
							el.setAttribute( 'aria-hidden', 'true' );
						} else {
							el.removeAttribute( 'tabindex' );
							el.removeAttribute( 'aria-hidden' );
						}
					}
				} else {
					for ( var j = 0; j < els.length; j++ ) {
						els[ j ].tabIndex = -1;
						els[ j ].setAttribute( 'aria-hidden', 'true' );
					}
				}
			}
			raf = requestAnimationFrame( frame );
		}
		raf = requestAnimationFrame( frame );
		stage._ufHaloDestroy = function () { alive = false; cancelAnimationFrame( raf ); if ( ro ) ro.disconnect(); };
	}
} )();
