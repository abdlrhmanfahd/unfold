<?php
/**
 * 3D worlds (instructors only).
 *
 * A world is one place in one coordinate frame (the lab, a building). It is built from drives:
 * raw QCar 2 sessions exactly as recorded on the car (bag/bag_0.db3, calib/, notes.txt), uploaded
 * as a ZIP. A worker (tools/session_export/world_worker.py) turns each drive into a map, the car's
 * path, camera frames and LiDAR scans, and places it in the world. Everything is private: raw files
 * and outputs live in wp-content/unfold-private/ and are served only to users who can review.
 */

defined( 'ABSPATH' ) || exit;

class Unfold_Worlds {

	const WORLD = 'unfold_world';
	const DRIVE = 'unfold_drive';

	const MAX_ZIP_BYTES = 17179869184; // 16 GB: one drive is ~3 GB raw.
	const CLAIM_TIMEOUT = 5400;        // A claimed drive is re-queued after 90 min without progress.
	const STATES        = array( 'queued', 'processing', 'ready', 'failed' );

	/** Files a viewer may fetch from a drive's output folder. */
	const FILE_RE = '/^(map\.bin|map\.json|path\.json|frames\.json|scans\.json|frames-\d{3}\.bin|scans-\d{3}\.bin|preview_top\.png|plan\.json|plan\.bin|preview_plan\.png|map_rgb\.bin|mesh\.json|mesh\.bin|cover\.png)$/';

	public static function init() {
		add_action( 'init', array( __CLASS__, 'register' ) );
		add_action( 'rest_api_init', array( __CLASS__, 'routes' ) );
		add_action( 'init', array( __CLASS__, 'register_assets' ), 16 );
		add_filter( 'the_content', array( __CLASS__, 'filter_content' ), 999 );
		add_shortcode( 'unfold_worlds', array( __CLASS__, 'worlds_shortcode' ) );
		add_action( 'template_redirect', array( __CLASS__, 'redirect_recordings' ) );
	}

	public static function register_assets() {
		$v = static function ( $rel ) {
			return UNFOLD_VERSION . '.' . ( is_file( UNFOLD_DIR . $rel ) ? filemtime( UNFOLD_DIR . $rel ) : 0 );
		};
		wp_register_style( 'unfold-worlds', UNFOLD_URL . 'assets/css/worlds.css', array( 'unfold' ), $v( 'assets/css/worlds.css' ) );
		wp_register_script( 'unfold-worlds', UNFOLD_URL . 'assets/js/worlds.js', array(), $v( 'assets/js/worlds.js' ), array( 'strategy' => 'defer' ) );
		wp_register_script( 'unfold-world', UNFOLD_URL . 'assets/js/world.js', array( 'unfold-qcar' ), $v( 'assets/js/world.js' ), array( 'strategy' => 'defer' ) );
	}

	private static function config() {
		return array(
			'rest'       => esc_url_raw( rest_url( Unfold_Rest::NS ) ),
			'nonce'      => wp_create_nonce( 'wp_rest' ),
			'worldUrl'   => esc_url_raw( Unfold_Portals::url( 'instructor', array( 'world' => '__ID__' ) ) ),
			'workerSeen' => (int) get_option( 'unfold_world_worker_seen', 0 ),
			'autoStart'  => defined( 'UNFOLD_WORLD_PYTHON' ) && defined( 'UNFOLD_WORLD_WORKER' ),
			'now'        => time(),
		);
	}

	private static function public_config() {
		return array(
			'rest'  => esc_url_raw( rest_url( Unfold_Rest::NS ) ),
			'nonce' => is_user_logged_in() ? wp_create_nonce( 'wp_rest' ) : '',
		);
	}

	/* ---------------------------------------------------------------------
	 * Instructor screens
	 * ------------------------------------------------------------------ */

	/** Portal tab: worlds, their recordings and their state. Filled in by worlds.js. */
	public static function worlds_tab() {
		wp_enqueue_style( 'unfold-worlds' );
		wp_enqueue_script( 'unfold-worlds' );
		wp_localize_script( 'unfold-worlds', 'UNFOLD_WORLDS', self::config() );
		return '<div class="ufw" data-ufw-list><p class="ufw-empty">' . esc_html__( 'Loading…', 'unfold' ) . '</p></div>';
	}

	/** The 3D simulation of one world (instructor portal): the same view as the public page, plus its state. */
	public static function world_screen( $world_id ) {
		wp_enqueue_style( 'unfold-portal' );
		$back = Unfold_Portals::url( 'instructor', array( 'tab' => 'worlds' ) );
		$pub  = self::is_published( $world_id );
		return '<div class="unfold uf-portal ufw-screen">'
			. '<header class="ufw-head"><a class="ufw-back" href="' . esc_url( $back ) . '">' . esc_html__( '← 3D worlds', 'unfold' ) . '</a>'
			. '<h1 class="ufw-title">' . esc_html( get_the_title( $world_id ) ) . '</h1>'
			. ( $pub ? '<a class="ufw-pill ufw-pill--ready" href="' . esc_url( get_permalink( $world_id ) ) . '">' . esc_html__( 'On the site', 'unfold' ) . ' ↗</a>' : '<span class="ufw-pill">' . esc_html__( 'Not published', 'unfold' ) . '</span>' )
			. '</header>' . self::sim_markup( $world_id, true ) . '</div>';
	}

	/** Stats line for a world: recordings, metres driven, minutes. */
	public static function stats( $world_id, $drives = null ) {
		$n = 0;
		$m = 0.0;
		$t = 0.0;
		foreach ( ( null !== $drives ? $drives : self::drives( $world_id ) ) as $d ) {
			if ( 'ready' !== self::state( $d->ID ) ) {
				continue;
			}
			$s = (array) get_post_meta( $d->ID, '_unfold_summary', true );
			$n++;
			$m += (float) ( $s['path_length_m'] ?? 0 );
			$t += (float) ( $s['duration_s'] ?? 0 );
		}
		return array( 'recordings' => $n, 'metres' => $m, 'minutes' => $t / 60 );
	}

	/** 3D simulation (and, when the world has clips, a "Sensor replay" toggle). */
	public static function sim_markup( $world_id, $staff = false ) {
		wp_enqueue_style( 'unfold-worlds' );
		wp_enqueue_script( 'unfold-world' );
		$cfg = $staff ? self::config() : self::public_config();
		wp_localize_script( 'unfold-world', 'UNFOLD_WORLDS', $cfg + array( 'world' => absint( $world_id ) ) );
		$clips  = self::clips( $world_id );
		$toggle = '';
		$replay = '';
		$uid = 'ufw-' . absint( $world_id );
		if ( $clips ) {
			$toggle = '<div class="ufw-switch" role="tablist" aria-label="' . esc_attr__( 'View', 'unfold' ) . '">'
				. '<button type="button" role="tab" id="' . esc_attr( $uid ) . '-tab-sim" aria-controls="' . esc_attr( $uid ) . '-panel-sim" data-panel="sim" aria-selected="true" tabindex="0">' . esc_html__( '3D simulation', 'unfold' ) . '</button>'
				. '<button type="button" role="tab" id="' . esc_attr( $uid ) . '-tab-replay" aria-controls="' . esc_attr( $uid ) . '-panel-replay" data-panel="replay" aria-selected="false" tabindex="-1">' . esc_html__( 'Sensor replay', 'unfold' ) . '</button></div>';
			$replay = '<div class="ufw-panel" id="' . esc_attr( $uid ) . '-panel-replay" role="tabpanel" aria-labelledby="' . esc_attr( $uid ) . '-tab-replay" data-panel-body="replay" hidden>' . Unfold_Session::shortcode( array( 'id' => $clips[0] ) ) . '</div>';
		}
		return '<div class="ufw-page" data-ufw-page>' . $toggle . '<div class="ufw-panel" id="' . esc_attr( $uid ) . '-panel-sim"' . ( $clips ? ' role="tabpanel" aria-labelledby="' . esc_attr( $uid ) . '-tab-sim"' : '' ) . ' data-panel-body="sim">'
			. '<section class="ufw-sim" data-ufw-sim aria-label="' . esc_attr__( '3D simulation', 'unfold' ) . '">'
			. '<div class="ufw-stage" tabindex="0" aria-label="' . esc_attr__( '3D world viewport', 'unfold' ) . '"><div class="ufw-gl"></div>'
			. '<figure class="ufw-inset"><canvas aria-label="' . esc_attr__( 'Front camera', 'unfold' ) . '" role="img"></canvas></figure>'
			. '<div class="ufw-hud" aria-live="off"><span data-hud="speed">–</span><span data-hud="turn">–</span></div>'
			. '<div class="ufw-views" role="group" aria-label="' . esc_attr__( 'Camera view', 'unfold' ) . '">'
			. '<button type="button" data-view="chase" aria-pressed="true">' . esc_html__( 'Behind', 'unfold' ) . '</button>'
			. '<button type="button" data-view="top" aria-pressed="false">' . esc_html__( 'Top', 'unfold' ) . '</button>'
			. '<button type="button" data-view="driver" aria-pressed="false">' . esc_html__( 'Driver', 'unfold' ) . '</button>'
			. '<button type="button" data-view="free" aria-pressed="false">' . esc_html__( 'Free', 'unfold' ) . '</button></div>'
			. '<div class="ufw-modes" role="group" aria-label="' . esc_attr__( 'Look', 'unfold' ) . '">'
			. '<button type="button" data-mode="points" aria-pressed="true">' . esc_html__( 'LiDAR points', 'unfold' ) . '</button>'
			. '<button type="button" data-mode="camera" aria-pressed="false">' . esc_html__( 'Real colours', 'unfold' ) . '</button>'
			. '<button type="button" data-mode="clean" aria-pressed="false">' . esc_html__( 'Clean', 'unfold' ) . '</button>'
			. '<button type="button" data-mode="split" aria-pressed="false">' . esc_html__( 'Side by side', 'unfold' ) . '</button></div>'
			. '<div class="ufw-toggles" role="group" aria-label="' . esc_attr__( 'Layers', 'unfold' ) . '">'
			. '<button type="button" data-layer="ceiling" aria-pressed="false">' . esc_html__( 'Ceiling', 'unfold' ) . '</button>'
			. '<button type="button" data-layer="scan" aria-pressed="true">' . esc_html__( 'Live LiDAR', 'unfold' ) . '</button>'
			. '<button type="button" data-layer="camera" aria-pressed="true">' . esc_html__( 'Camera', 'unfold' ) . '</button></div>'
			. '<div class="ufw-drivepad" hidden role="group" aria-label="' . esc_attr__( 'Drive QCar controls', 'unfold' ) . '">'
			. '<div class="ufw-pad-grid">'
			. '<span aria-hidden="true"></span><button type="button" data-pad="fwd" aria-label="' . esc_attr__( 'Drive forward (W or Up arrow)', 'unfold' ) . '">▲</button><span aria-hidden="true"></span>'
			. '<button type="button" data-pad="left" aria-label="' . esc_attr__( 'Steer left (A or Left arrow)', 'unfold' ) . '">◄</button>'
			. '<button type="button" data-pad="rev" aria-label="' . esc_attr__( 'Reverse (S or Down arrow)', 'unfold' ) . '">▼</button>'
			. '<button type="button" data-pad="right" aria-label="' . esc_attr__( 'Steer right (D or Right arrow)', 'unfold' ) . '">►</button>'
			. '</div><button type="button" class="ufw-btn ufw-btn--ghost" data-pad="brake" aria-label="' . esc_attr__( 'Brake (Space)', 'unfold' ) . '" style="width:100%;justify-content:center;font-size:12.5px">' . esc_html__( 'Brake', 'unfold' ) . '</button>'
			. '<span class="ufw-drivehint">' . esc_html__( 'WASD / Arrows · Space brake · R reset', 'unfold' ) . '</span></div>'
			. '<p class="ufw-status" aria-live="polite">' . esc_html__( 'Loading the world…', 'unfold' ) . '</p></div>'
			. '<div class="ufw-bar">'
			. '<span class="ufw-seg ufw-simmode" role="group" aria-label="' . esc_attr__( 'Simulation mode', 'unfold' ) . '">'
			. '<button type="button" data-sim-mode="replay" aria-pressed="true">' . esc_html__( 'Replay', 'unfold' ) . '</button>'
			. '<button type="button" data-sim-mode="drive" aria-pressed="false">' . esc_html__( 'Drive car', 'unfold' ) . '</button></span>'
			. '<button type="button" class="ufw-play" aria-label="' . esc_attr__( 'Play', 'unfold' ) . '"><span aria-hidden="true"></span></button>'
			. '<span class="ufw-drives" role="group" aria-label="' . esc_attr__( 'Recording', 'unfold' ) . '"></span>'
			. '<input type="range" class="ufw-slider" min="0" max="1" step="0.01" value="0" aria-label="' . esc_attr__( 'Time', 'unfold' ) . '">'
			. '<output class="ufw-time">0:00 / 0:00</output>'
			. '<span class="ufw-seg ufw-speed" role="group" aria-label="' . esc_attr__( 'Speed', 'unfold' ) . '">'
			. '<button type="button" data-speed="1" aria-pressed="true">1×</button><button type="button" data-speed="2" aria-pressed="false">2×</button><button type="button" data-speed="4" aria-pressed="false">4×</button></span>'
			. '<button type="button" class="ufw-reset" data-drive-reset hidden>' . esc_html__( 'Reset car', 'unfold' ) . '</button>'
			. '</div></section></div>' . $replay . '</div>';
	}

	/* ---------------------------------------------------------------------
	 * Public pages
	 * ------------------------------------------------------------------ */

	/** /worlds/<slug>/: the world as a project page. */
	public static function filter_content( $content ) {
		static $busy = false;
		if ( $busy || ! is_singular( self::WORLD ) || get_the_ID() !== get_queried_object_id() ) {
			return $content;
		}
		$busy = true;
		$id   = get_queried_object_id();
		$st   = self::stats( $id );
		$line = array_filter( array(
			sprintf( _n( '%d recording', '%d recordings', $st['recordings'], 'unfold' ), $st['recordings'] ),
			$st['metres'] ? sprintf( __( '%s m driven', 'unfold' ), number_format_i18n( $st['metres'] ) ) : '',
			$st['minutes'] ? sprintf( __( '%s min', 'unfold' ), number_format_i18n( $st['minutes'], 0 ) ) : '',
		) );
		$html = '<div class="unfold ufw-public"><header class="ufw-head"><p class="ufw-kind">' . esc_html__( '3D world · QCar 2', 'unfold' ) . '</p>'
			. '<h1 class="ufw-title">' . esc_html( get_the_title( $id ) ) . '</h1><p class="ufw-stats">' . esc_html( implode( ' · ', $line ) ) . '</p></header>'
			. self::sim_markup( $id ) . '</div>';
		$busy = false;
		return $html;
	}

	/** Floor plan of the merged world if built, else the first ready recording. */
	public static function cover_url( $world_id, $drives = null ) {
		$wdir = self::existing_dir( $world_id, 'world' );
		if ( $wdir && is_file( $wdir . '/out/cover.png' ) ) {
			return add_query_arg( 'name', 'cover.png', rest_url( Unfold_Rest::NS . '/worlds/' . absint( $world_id ) . '/file' ) );
		}
		foreach ( ( null !== $drives ? $drives : self::drives( $world_id ) ) as $d ) {
			if ( 'ready' === self::state( $d->ID ) ) {
				$ddir = self::existing_dir( $d->ID, 'drive' );
				if ( $ddir && is_file( $ddir . '/out/cover.png' ) ) {
					return add_query_arg( 'name', 'cover.png', rest_url( Unfold_Rest::NS . '/drives/' . $d->ID . '/file' ) );
				}
			}
		}
		return '';
	}

	/** [unfold_worlds] — published worlds as project cards. Renders nothing when there are none. */
	public static function worlds_shortcode( $atts ) {
		$atts   = shortcode_atts( array( 'heading' => 'yes' ), $atts, 'unfold_worlds' );
		$worlds = get_posts( array( 'post_type' => self::WORLD, 'post_status' => 'publish', 'numberposts' => 50, 'orderby' => 'date', 'order' => 'DESC' ) );
		if ( ! $worlds ) {
			return '';
		}
		wp_enqueue_style( 'unfold' );
		wp_enqueue_style( 'unfold-worlds' );
		$cards = '';
		foreach ( $worlds as $w ) {
			$drives = self::drives( $w->ID );
			$st     = self::stats( $w->ID, $drives );
			$cover  = self::cover_url( $w->ID, $drives );
			$placeholder = '<svg viewBox="0 0 320 180" aria-hidden="true"><rect width="320" height="180" fill="#F8FAFC"/><g stroke="#CBD5E1" stroke-width="1"><line x1="40" y1="36" x2="280" y2="36"/><line x1="40" y1="72" x2="280" y2="72"/><line x1="40" y1="108" x2="280" y2="108"/><line x1="40" y1="144" x2="280" y2="144"/><line x1="80" y1="20" x2="80" y2="160"/><line x1="160" y1="20" x2="160" y2="160"/><line x1="240" y1="20" x2="240" y2="160"/></g><path d="M70 130 C110 130, 120 60, 165 65 C210 70, 210 120, 250 105" fill="none" stroke="#087567" stroke-width="3" stroke-linecap="round"/><circle cx="250" cy="105" r="5" fill="#087567"/></svg>';
			$cards .= '<li class="uf-card ufw-card-world"><a class="uf-card-link" href="' . esc_url( get_permalink( $w ) ) . '">'
				. '<div class="uf-card-media ufw-card-media">' . ( $cover ? '<img src="' . esc_url( $cover ) . '" alt="" loading="lazy">' : $placeholder ) . '<span class="ufw-card-tag">' . esc_html__( '3D world', 'unfold' ) . '</span></div>'
				. '<div class="uf-card-body">'
				. '<p class="uf-card-meta"><span>' . esc_html( sprintf( _n( '%d recording', '%d recordings', $st['recordings'], 'unfold' ), $st['recordings'] ) ) . '</span>'
				. ( $st['metres'] ? '<span>' . esc_html( sprintf( __( '%s m driven', 'unfold' ), number_format_i18n( $st['metres'] ) ) ) . '</span>' : '' )
				. ( self::clips( $w->ID ) ? '<span>' . esc_html__( 'Sensor replay', 'unfold' ) . '</span>' : '' ) . '</p>'
				. '<h2 class="uf-card-title">' . esc_html( get_the_title( $w ) ) . '</h2>'
				. '<p class="uf-card-kv"><span>' . esc_html__( 'QCar 2 · 3D map', 'unfold' ) . '</span><span class="uf-card-go">' . esc_html__( 'Explore', 'unfold' ) . ' <span aria-hidden="true">→</span></span></p>'
				. '</div></a></li>';
		}
		return '<div class="unfold uf-gallery ufw-worlds">'
			. ( 'yes' === $atts['heading'] ? '<h2 class="ufw-worlds-title">' . esc_html__( '3D worlds', 'unfold' ) . '</h2>' : '' )
			. '<ul class="uf-cards">' . $cards . '</ul></div>';
	}

	/** The old Recordings page now lives inside its world (as "Sensor replay"). */
	public static function redirect_recordings() {
		if ( ! is_page( 'recordings' ) ) {
			return;
		}
		foreach ( get_posts( array( 'post_type' => self::WORLD, 'post_status' => 'publish', 'numberposts' => 20 ) ) as $w ) {
			if ( self::clips( $w->ID ) ) {
				wp_safe_redirect( get_permalink( $w ), 301 );
				exit;
			}
		}
	}

	public static function register() {
		$args = array( 'public' => false, 'show_ui' => false, 'show_in_rest' => false, 'rewrite' => false, 'query_var' => false, 'supports' => array( 'title' ) );
		// A world is a draft until an instructor publishes it; then it has a public page at /worlds/<slug>/.
		register_post_type( self::WORLD, array(
			'label'               => __( '3D worlds', 'unfold' ),
			'public'              => true,
			'publicly_queryable'  => true,
			'exclude_from_search' => true,
			'show_ui'             => false,
			'show_in_rest'        => false,
			'show_in_nav_menus'   => false,
			'has_archive'         => false,
			'rewrite'             => array( 'slug' => 'worlds', 'with_front' => false ),
			'supports'            => array( 'title' ),
		) );
		register_post_type( self::DRIVE, $args + array( 'label' => __( 'Drives', 'unfold' ), 'hierarchical' => false ) );
		if ( get_option( 'unfold_worlds_rewrite' ) !== '1' ) {
			flush_rewrite_rules( false );
			update_option( 'unfold_worlds_rewrite', '1' );
		}
	}

	public static function is_published( $world_id ) {
		return 'publish' === get_post_status( $world_id );
	}

	/** Replay clips (uploads/unfold/sessions/<id>/) shown with this world as "Sensor replay". */
	public static function clips( $world_id ) {
		$c = get_post_meta( $world_id, '_unfold_clips', true );
		return array_values( array_filter( is_array( $c ) ? $c : array(), static function ( $id ) {
			return (bool) Unfold_Session::locate( $id );
		} ) );
	}

	/* ---------------------------------------------------------------------
	 * Storage
	 * ------------------------------------------------------------------ */

	private static function existing_dir( $post_id, $prefix ) {
		$post_id = absint( $post_id );
		$base    = Unfold_Workflow::private_root() . '/worlds/';
		$key     = get_post_meta( $post_id, '_unfold_store_key', true );
		if ( is_string( $key ) && preg_match( '/^[a-f0-9]{32}$/', $key ) && is_dir( $base . $key ) ) {
			return $base . $key;
		}
		$legacy = $base . $prefix . '-' . $post_id;
		return is_dir( $legacy ) ? $legacy : null;
	}

	private static function store_dir( $post_id, $prefix ) {
		$post_id = absint( $post_id );
		$base    = Unfold_Workflow::private_root() . '/worlds/';
		$key     = get_post_meta( $post_id, '_unfold_store_key', true );
		if ( is_string( $key ) && preg_match( '/^[a-f0-9]{32}$/', $key ) ) {
			$dir = $base . $key;
			wp_mkdir_p( $dir . '/out' );
			return $dir;
		}
		$legacy = $base . $prefix . '-' . $post_id;
		if ( is_dir( $legacy ) ) {
			wp_mkdir_p( $legacy . '/out' );
			return $legacy;
		}
		$key = bin2hex( random_bytes( 16 ) );
		update_post_meta( $post_id, '_unfold_store_key', $key );
		$dir = $base . $key;
		wp_mkdir_p( $dir . '/out' );
		return $dir;
	}

	public static function drive_dir( $drive_id ) {
		return self::store_dir( $drive_id, 'drive' );
	}

	public static function out_dir( $drive_id ) {
		return self::drive_dir( $drive_id ) . '/out';
	}

	public static function world_dir( $world_id ) {
		return self::store_dir( $world_id, 'world' );
	}

	public static function world_out_dir( $world_id ) {
		return self::world_dir( $world_id ) . '/out';
	}

	public static function has_merged_map( $world_id ) {
		$dir = self::existing_dir( $world_id, 'world' );
		if ( ! $dir ) {
			return false;
		}
		return is_file( $dir . '/out/map.bin' ) && is_file( $dir . '/out/map.json' );
	}

	/** The title as typed (no typographic entities like &#8211;), for JSON that the page escapes itself. */
	public static function plain_title( $post ) {
		return html_entity_decode( get_the_title( $post ), ENT_QUOTES | ENT_HTML5, 'UTF-8' );
	}

	public static function zip_path( $drive_id ) {
		$of = absint( get_post_meta( $drive_id, '_unfold_zip_of', true ) );
		$p  = self::drive_dir( $of ? $of : $drive_id ) . '/raw.zip';
		return is_file( $p ) ? $p : null;
	}

	/* ---------------------------------------------------------------------
	 * Data
	 * ------------------------------------------------------------------ */

	public static function worlds() {
		return get_posts( array( 'post_type' => self::WORLD, 'post_status' => array( 'publish', 'draft' ), 'numberposts' => 100, 'orderby' => 'date', 'order' => 'ASC' ) );
	}

	public static function drives( $world_id ) {
		return get_posts( array( 'post_type' => self::DRIVE, 'post_status' => 'publish', 'post_parent' => absint( $world_id ), 'numberposts' => 200, 'orderby' => 'date', 'order' => 'ASC' ) );
	}

	public static function state( $drive_id ) {
		$s = get_post_meta( $drive_id, '_unfold_state', true );
		return in_array( $s, self::STATES, true ) ? $s : 'queued';
	}

	/** Identity unless the worker or an instructor placed the drive in the world. Row-major 4x4. */
	public static function transform( $drive_id ) {
		$t = get_post_meta( $drive_id, '_unfold_T', true );
		return ( is_array( $t ) && 16 === count( $t ) ) ? array_map( 'floatval', $t ) : array( 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1 );
	}

	public static function drive_payload( $d ) {
		$id    = $d->ID;
		$state = self::state( $id );
		$prog  = get_post_meta( $id, '_unfold_progress', true );
		$sum   = get_post_meta( $id, '_unfold_summary', true );
		return array(
			'id'        => $id,
			'name'      => self::plain_title( $d ),
			'state'     => $state,
			'progress'  => is_array( $prog ) ? $prog : null,
			'started'   => 'processing' === $state ? (int) ( get_post_meta( $id, '_unfold_job', true )['claimed_at'] ?? 0 ) : 0,
			'error'     => 'failed' === $state ? (string) get_post_meta( $id, '_unfold_error', true ) : '',
			'summary'   => is_array( $sum ) ? $sum : null,
			'T'         => self::transform( $id ),
			'placement' => (string) get_post_meta( $id, '_unfold_placement', true ),
			'files'     => 'ready' === $state ? rest_url( Unfold_Rest::NS . '/drives/' . $id . '/file' ) : null,
			'uploaded'  => get_post_time( 'U', true, $d ),
		);
	}

	public static function world_payload( $w ) {
		$pub = self::is_published( $w->ID );
		$ms  = get_post_meta( $w->ID, '_unfold_merged', true );
		return array(
			'id'            => $w->ID,
			'name'          => self::plain_title( $w ),
			'published'     => $pub,
			'url'           => $pub ? get_permalink( $w ) : '',
			'merged'        => self::has_merged_map( $w->ID ),
			'mergePending'  => (bool) get_post_meta( $w->ID, '_unfold_merge_pending', true ),
			'mergedSummary' => is_array( $ms ) ? $ms : null,
			'drives'        => array_map( array( __CLASS__, 'drive_payload' ), self::drives( $w->ID ) ),
		);
	}

	/** What a viewer needs (no errors, no job details): ready recordings only. */
	public static function view_payload( $w ) {
		$drives = array();
		foreach ( self::drives( $w->ID ) as $d ) {
			if ( 'ready' === self::state( $d->ID ) ) {
				$p        = self::drive_payload( $d );
				$drives[] = array_intersect_key( $p, array_flip( array( 'id', 'name', 'state', 'T', 'placement', 'files', 'summary' ) ) );
			}
		}
		return array(
			'id'          => $w->ID,
			'name'        => self::plain_title( $w ),
			'mergedFiles' => self::has_merged_map( $w->ID ) ? rest_url( Unfold_Rest::NS . '/worlds/' . $w->ID . '/file' ) : null,
			'drives'      => $drives,
		);
	}

	private static function can_view_world( $world_id ) {
		return self::WORLD === get_post_type( $world_id ) && ( self::is_published( $world_id ) || current_user_can( Unfold_Accounts::CAP_REVIEW ) );
	}

	private static function can_manage_world( $world_id ) {
		$world_id = absint( $world_id );
		if ( ! $world_id || self::WORLD !== get_post_type( $world_id ) ) {
			return false;
		}
		$uid = get_current_user_id();
		if ( ! $uid || ! user_can( $uid, Unfold_Accounts::CAP_REVIEW ) ) {
			return false;
		}
		if ( Unfold_Accounts::can_manage_roles( $uid ) ) {
			return true;
		}
		$author = (int) get_post_field( 'post_author', $world_id );
		return 0 === $author || $author === $uid;
	}

	public static function worker_callback_auth( WP_REST_Request $r ) {
		if ( Unfold_Rest::worker_auth( $r ) ) {
			return true;
		}
		$id     = absint( $r['id'] );
		$b      = $r->get_json_params();
		$jid    = is_array( $b ) ? (string) ( $b['job_id'] ?? '' ) : '';
		$secret = is_array( $b ) ? (string) ( $b['job_secret'] ?? '' ) : '';
		if ( '' === $jid || '' === $secret ) {
			return false;
		}
		if ( false !== strpos( $r->get_route(), '/worker/worlds/' ) ) {
			$job = get_post_meta( $id, '_unfold_merge_job', true );
			return self::WORLD === get_post_type( $id )
				&& is_array( $job )
				&& ! empty( $job['id'] )
				&& ! empty( $job['secret'] )
				&& (int) ( $job['claimed_at'] ?? 0 ) > 0
				&& hash_equals( (string) $job['id'], $jid )
				&& hash_equals( (string) $job['secret'], $secret );
		}
		$job = get_post_meta( $id, '_unfold_job', true );
		return self::DRIVE === get_post_type( $id )
			&& 'processing' === self::state( $id )
			&& is_array( $job )
			&& ! empty( $job['id'] )
			&& ! empty( $job['secret'] )
			&& (int) ( $job['claimed_at'] ?? 0 ) > 0
			&& hash_equals( (string) $job['id'], $jid )
			&& hash_equals( (string) $job['secret'], $secret );
	}

	private static function sanitize_meta_tree( $val, $depth = 0 ) {
		if ( $depth > 6 ) {
			return null;
		}
		if ( is_null( $val ) || is_bool( $val ) || is_int( $val ) ) {
			return $val;
		}
		if ( is_float( $val ) ) {
			return is_finite( $val ) ? $val : 0.0;
		}
		if ( is_string( $val ) ) {
			return mb_substr( sanitize_text_field( $val ), 0, 1000 );
		}
		if ( is_array( $val ) ) {
			$out = array();
			$cnt = 0;
			foreach ( $val as $k => $v ) {
				if ( ++$cnt > 200 ) {
					break;
				}
				$clean_k         = is_int( $k ) ? $k : mb_substr( sanitize_key( (string) $k ), 0, 64 );
				$out[ $clean_k ] = self::sanitize_meta_tree( $v, $depth + 1 );
			}
			return $out;
		}
		return null;
	}

	/* ---------------------------------------------------------------------
	 * REST
	 * ------------------------------------------------------------------ */

	public static function routes() {
		$ns     = Unfold_Rest::NS;
		$staff  = static function () {
			return current_user_can( Unfold_Accounts::CAP_REVIEW );
		};
		$worker   = array( 'Unfold_Rest', 'worker_auth' );
		$cb_auth  = array( __CLASS__, 'worker_callback_auth' );
		$num      = array( 'id' => array( 'validate_callback' => static function ( $v ) { return is_numeric( $v ); } ) );

		register_rest_route( $ns, '/worlds', array(
			array( 'methods' => 'GET', 'callback' => array( __CLASS__, 'rest_list' ), 'permission_callback' => $staff ),
			array( 'methods' => 'POST', 'callback' => array( __CLASS__, 'rest_create' ), 'permission_callback' => $staff ),
		) );
		register_rest_route( $ns, '/worlds/(?P<id>\d+)', array(
			array( 'methods' => 'GET', 'callback' => array( __CLASS__, 'rest_world' ), 'permission_callback' => $staff, 'args' => $num ),
			array( 'methods' => 'DELETE', 'callback' => array( __CLASS__, 'rest_delete_world' ), 'permission_callback' => $staff, 'args' => $num ),
		) );
		register_rest_route( $ns, '/drives/(?P<id>\d+)', array( 'methods' => 'DELETE', 'callback' => array( __CLASS__, 'rest_delete_drive' ), 'permission_callback' => $staff, 'args' => $num ) );
		register_rest_route( $ns, '/worlds/(?P<id>\d+)/uploads', array( 'methods' => 'POST', 'callback' => array( __CLASS__, 'rest_upload_start' ), 'permission_callback' => $staff, 'args' => $num ) );
		register_rest_route( $ns, '/worlds/(?P<id>\d+)/uploads/(?P<uid>[a-f0-9]{32})/complete', array( 'methods' => 'POST', 'callback' => array( __CLASS__, 'rest_upload_complete' ), 'permission_callback' => $staff, 'args' => $num ) );
		register_rest_route( $ns, '/drives/(?P<id>\d+)/retry', array( 'methods' => 'POST', 'callback' => array( __CLASS__, 'rest_retry' ), 'permission_callback' => $staff, 'args' => $num ) );
		// Files and the viewer payload: anyone for a published world, instructors for drafts.
		register_rest_route( $ns, '/drives/(?P<id>\d+)/file', array( 'methods' => 'GET', 'callback' => array( __CLASS__, 'rest_file' ), 'args' => $num,
			'permission_callback' => static function ( WP_REST_Request $r ) {
				return self::can_view_world( (int) wp_get_post_parent_id( (int) $r['id'] ) );
			} ) );
		register_rest_route( $ns, '/worlds/(?P<id>\d+)/file', array( 'methods' => 'GET', 'callback' => array( __CLASS__, 'rest_world_file' ), 'args' => $num,
			'permission_callback' => static function ( WP_REST_Request $r ) {
				return self::can_view_world( (int) $r['id'] );
			} ) );
		register_rest_route( $ns, '/worlds/(?P<id>\d+)/view', array( 'methods' => 'GET', 'callback' => array( __CLASS__, 'rest_view' ), 'args' => $num,
			'permission_callback' => static function ( WP_REST_Request $r ) {
				return self::can_view_world( (int) $r['id'] );
			} ) );
		register_rest_route( $ns, '/worlds/(?P<id>\d+)/merge', array( 'methods' => 'POST', 'callback' => array( __CLASS__, 'rest_merge' ), 'permission_callback' => $staff, 'args' => $num ) );
		register_rest_route( $ns, '/worlds/(?P<id>\d+)/rename', array( 'methods' => 'POST', 'callback' => array( __CLASS__, 'rest_rename' ), 'permission_callback' => $staff, 'args' => $num ) );
		register_rest_route( $ns, '/drives/(?P<id>\d+)/rename', array( 'methods' => 'POST', 'callback' => array( __CLASS__, 'rest_rename' ), 'permission_callback' => $staff, 'args' => $num ) );
		register_rest_route( $ns, '/worlds/(?P<id>\d+)/publish', array( 'methods' => 'POST', 'callback' => array( __CLASS__, 'rest_publish' ), 'permission_callback' => $staff, 'args' => $num ) );

		register_rest_route( $ns, '/worker/drives/next', array( 'methods' => 'POST', 'callback' => array( __CLASS__, 'worker_next' ), 'permission_callback' => $worker ) );
		register_rest_route( $ns, '/worker/drives/(?P<id>\d+)/zip', array( 'methods' => 'GET', 'callback' => array( __CLASS__, 'worker_zip' ), 'permission_callback' => $worker, 'args' => $num ) );
		register_rest_route( $ns, '/worker/drives/(?P<id>\d+)/progress', array( 'methods' => 'POST', 'callback' => array( __CLASS__, 'worker_progress' ), 'permission_callback' => $cb_auth, 'args' => $num ) );
		register_rest_route( $ns, '/worker/drives/(?P<id>\d+)/result', array( 'methods' => 'POST', 'callback' => array( __CLASS__, 'worker_result' ), 'permission_callback' => $cb_auth, 'args' => $num ) );
		register_rest_route( $ns, '/worker/worlds/(?P<id>\d+)/merged', array( 'methods' => 'POST', 'callback' => array( __CLASS__, 'worker_merged' ), 'permission_callback' => $cb_auth, 'args' => $num ) );
	}

	private static function world_or_error( $id ) {
		$w = get_post( absint( $id ) );
		return ( $w && self::WORLD === $w->post_type ) ? $w : new WP_Error( 'unfold_world', __( 'World not found.', 'unfold' ), array( 'status' => 404 ) );
	}

	private static function drive_or_error( $id ) {
		$d = get_post( absint( $id ) );
		return ( $d && self::DRIVE === $d->post_type ) ? $d : new WP_Error( 'unfold_drive', __( 'Recording not found.', 'unfold' ), array( 'status' => 404 ) );
	}

	public static function rest_list() {
		return array_map( array( __CLASS__, 'world_payload' ), self::worlds() );
	}

	public static function rest_create( WP_REST_Request $r ) {
		$name = trim( sanitize_text_field( (string) $r['name'] ) );
		if ( '' === $name || mb_strlen( $name ) > 60 ) {
			return new WP_Error( 'unfold_name', __( 'Give the world a name (up to 60 characters).', 'unfold' ), array( 'status' => 400 ) );
		}
		$id = wp_insert_post( array( 'post_type' => self::WORLD, 'post_status' => 'draft', 'post_title' => $name, 'post_name' => sanitize_title( $name ), 'post_author' => get_current_user_id() ), true );
		return is_wp_error( $id ) ? $id : self::world_payload( get_post( $id ) );
	}

	public static function rest_view( WP_REST_Request $r ) {
		return self::view_payload( get_post( (int) $r['id'] ) );
	}

	/** Rename a world or a recording. A draft world's address follows its name; a published one keeps its link. */
	public static function rest_rename( WP_REST_Request $r ) {
		$is_world = false !== strpos( $r->get_route(), '/worlds/' );
		$obj      = $is_world ? self::world_or_error( $r['id'] ) : self::drive_or_error( $r['id'] );
		if ( is_wp_error( $obj ) ) {
			return $obj;
		}
		$wid = $is_world ? $obj->ID : (int) $obj->post_parent;
		if ( ! self::can_manage_world( $wid ) ) {
			return new WP_Error( 'unfold_forbidden', __( 'Only the world owner or Lead Instructor can modify this world.', 'unfold' ), array( 'status' => 403 ) );
		}
		$name = trim( sanitize_text_field( (string) $r['name'] ) );
		if ( '' === $name || mb_strlen( $name ) > 60 ) {
			return new WP_Error( 'unfold_name', __( 'Use a name of 1 to 60 characters.', 'unfold' ), array( 'status' => 400 ) );
		}
		$up = array( 'ID' => $obj->ID, 'post_title' => $name );
		if ( $is_world && ! self::is_published( $obj->ID ) ) {
			$up['post_name'] = sanitize_title( $name );
		}
		wp_update_post( $up );
		$w = get_post( $wid );
		return self::world_payload( $w );
	}

	public static function rest_publish( WP_REST_Request $r ) {
		$w = self::world_or_error( $r['id'] );
		if ( is_wp_error( $w ) ) {
			return $w;
		}
		if ( ! self::can_manage_world( $w->ID ) ) {
			return new WP_Error( 'unfold_forbidden', __( 'Only the world owner or Lead Instructor can publish or unpublish this world.', 'unfold' ), array( 'status' => 403 ) );
		}
		$on = rest_sanitize_boolean( $r['on'] ?? true );
		if ( $on && ! array_filter( self::drives( $w->ID ), static function ( $d ) { return 'ready' === self::state( $d->ID ); } ) ) {
			return new WP_Error( 'unfold_empty', __( 'Publish it once at least one recording is ready.', 'unfold' ), array( 'status' => 409 ) );
		}
		wp_update_post( array( 'ID' => $w->ID, 'post_status' => $on ? 'publish' : 'draft' ) );
		return self::world_payload( get_post( $w->ID ) );
	}

	public static function queue_merge( $world_id, $relink = true ) {
		update_post_meta( $world_id, '_unfold_merge_pending', $relink ? 'relink' : '1' );
		update_post_meta( $world_id, '_unfold_merge_job', array( 'id' => wp_generate_uuid4(), 'secret' => bin2hex( random_bytes( 24 ) ), 'claimed_at' => 0 ) );
	}

	public static function rest_merge( WP_REST_Request $r ) {
		$w = self::world_or_error( $r['id'] );
		if ( is_wp_error( $w ) ) {
			return $w;
		}
		if ( ! self::can_manage_world( $w->ID ) ) {
			return new WP_Error( 'unfold_forbidden', __( 'Only the world owner or Lead Instructor can merge this world.', 'unfold' ), array( 'status' => 403 ) );
		}
		$ready = array_filter( self::drives( $w->ID ), static function ( $d ) {
			return 'ready' === self::state( $d->ID ) && 'unaligned' !== (string) get_post_meta( $d->ID, '_unfold_placement', true );
		} );
		if ( count( $ready ) < 2 ) {
			return new WP_Error( 'unfold_merge', __( 'At least two aligned ready recordings are needed to merge.', 'unfold' ), array( 'status' => 409 ) );
		}
		self::queue_merge( $w->ID, rest_sanitize_boolean( $r['relink'] ?? true ) );
		self::launch();
		return self::world_payload( get_post( $w->ID ) );
	}

	public static function rest_world( WP_REST_Request $r ) {
		$w = self::world_or_error( $r['id'] );
		return is_wp_error( $w ) ? $w : self::world_payload( $w );
	}

	/** Same chunked upload as project ZIPs (PUT /uploads/<uid>), with a larger limit. */
	public static function rest_upload_start( WP_REST_Request $r ) {
		$w = self::world_or_error( $r['id'] );
		if ( is_wp_error( $w ) ) {
			return $w;
		}
		if ( ! self::can_manage_world( $w->ID ) ) {
			return new WP_Error( 'unfold_forbidden', __( 'Only the world owner or Lead Instructor can upload to this world.', 'unfold' ), array( 'status' => 403 ) );
		}
		$name = (string) $r['name'];
		$size = (int) $r['size'];
		if ( $size <= 0 || $size > self::MAX_ZIP_BYTES ) {
			return new WP_Error( 'unfold_size', __( 'The ZIP must be smaller than 16 GB.', 'unfold' ), array( 'status' => 400 ) );
		}
		if ( 'zip' !== strtolower( pathinfo( $name, PATHINFO_EXTENSION ) ) ) {
			return new WP_Error( 'unfold_type', __( 'Upload the recording as a .zip file.', 'unfold' ), array( 'status' => 400 ) );
		}
		Unfold_Workflow::purge_stale_uploads();
		if ( ! Unfold_Workflow::user_upload_slot_available( get_current_user_id() ) ) {
			return new WP_Error( 'unfold_quota', __( 'Too many uploads in progress. Finish or wait for existing uploads.', 'unfold' ), array( 'status' => 429 ) );
		}
		$uid = bin2hex( random_bytes( 16 ) );
		wp_mkdir_p( Unfold_Workflow::upload_dir( $uid ) );
		set_transient( 'unfold_upload_' . $uid, array( 'user' => get_current_user_id(), 'name' => sanitize_file_name( $name ), 'size' => $size, 'received' => 0, 'world' => $w->ID ), DAY_IN_SECONDS );
		return array( 'upload_id' => $uid, 'chunk_bytes' => Unfold_Workflow::CHUNK_BYTES );
	}

	public static function rest_upload_complete( WP_REST_Request $r ) {
		$w   = self::world_or_error( $r['id'] );
		$uid = (string) $r['uid'];
		$u   = get_transient( 'unfold_upload_' . $uid );
		if ( is_wp_error( $w ) ) {
			return $w;
		}
		if ( ! self::can_manage_world( $w->ID ) ) {
			return new WP_Error( 'unfold_forbidden', __( 'Only the world owner or Lead Instructor can upload to this world.', 'unfold' ), array( 'status' => 403 ) );
		}
		if ( ! $u || (int) $u['user'] !== get_current_user_id() || (int) ( $u['world'] ?? 0 ) !== $w->ID ) {
			return new WP_Error( 'unfold_upload', __( 'Upload not found or expired.', 'unfold' ), array( 'status' => 404 ) );
		}
		$tmp  = Unfold_Workflow::upload_dir( $uid );
		$part = $tmp . '/part';
		if ( (int) $u['received'] !== (int) $u['size'] || ! is_file( $part ) ) {
			return new WP_Error( 'unfold_upload', __( 'The upload is not complete.', 'unfold' ), array( 'status' => 400 ) );
		}
		delete_transient( 'unfold_upload_' . $uid );
		$sessions = self::sessions_in_zip( $part );
		if ( is_wp_error( $sessions ) ) {
			self::rrmdir( $tmp );
			return $sessions;
		}
		// One drive per recording folder in the ZIP; the first drive keeps the file, the others point to it.
		$owner   = 0;
		$created = array();
		foreach ( $sessions as $folder ) {
			$title = '' !== $folder ? wp_basename( $folder ) : preg_replace( '/\.zip$/i', '', $u['name'] );
			$id    = wp_insert_post( array( 'post_type' => self::DRIVE, 'post_status' => 'publish', 'post_parent' => $w->ID, 'post_title' => $title, 'post_author' => get_current_user_id() ), true );
			if ( is_wp_error( $id ) ) {
				foreach ( $created as $cid ) {
					self::delete_drive( $cid );
				}
				self::rrmdir( $tmp );
				return $id;
			}
			$created[] = $id;
			if ( ! $owner ) {
				$owner = $id;
				if ( ! @rename( $part, self::drive_dir( $id ) . '/raw.zip' ) ) { // phpcs:ignore WordPress.PHP.NoSilencedErrors,WordPress.WP.AlternativeFunctions
					foreach ( $created as $cid ) {
						self::delete_drive( $cid );
					}
					self::rrmdir( $tmp );
					return new WP_Error( 'unfold_io', __( 'Could not move uploaded recording.', 'unfold' ), array( 'status' => 500 ) );
				}
			} else {
				update_post_meta( $id, '_unfold_zip_of', $owner );
			}
			update_post_meta( $id, '_unfold_session', $folder );
			self::queue( $id );
		}
		self::rrmdir( $tmp );
		self::launch();
		return self::world_payload( $w );
	}

	/**
	 * Folders in the ZIP that look like a QCar 2 recording: <folder>/bag/bag_0.db3 (+ notes.txt).
	 * Reads only the central directory.
	 */
	public static function sessions_in_zip( $file ) {
		if ( ! class_exists( 'ZipArchive' ) ) {
			return new WP_Error( 'unfold_zip', 'ZipArchive is missing on this server.', array( 'status' => 500 ) );
		}
		$z = new ZipArchive();
		if ( true !== $z->open( $file, ZipArchive::RDONLY ) ) {
			return new WP_Error( 'unfold_zip', __( 'That file is not a readable ZIP.', 'unfold' ), array( 'status' => 400 ) );
		}
		if ( $z->numFiles > 25000 ) {
			$z->close();
			return new WP_Error( 'unfold_zip', __( 'The ZIP has too many entries (max 25,000).', 'unfold' ), array( 'status' => 400 ) );
		}
		$found      = array();
		$total_size = 0;
		for ( $i = 0; $i < $z->numFiles; $i++ ) {
			$stat = $z->statIndex( $i );
			$n    = str_replace( '\\', '/', (string) $z->getNameIndex( $i ) );
			if ( '' === $n || '/' === $n[0] || false !== strpos( $n, '..' ) || false !== strpos( $n, ':' ) || false !== strpos( $n, "\0" ) ) {
				$z->close();
				return new WP_Error( 'unfold_zip', __( 'Unsafe file path inside the ZIP.', 'unfold' ), array( 'status' => 400 ) );
			}
			if ( is_array( $stat ) ) {
				$mode = ( (int) ( $stat['external_attributes'] ?? 0 ) >> 16 ) & 0xF000;
				if ( 0xA000 === $mode ) {
					$z->close();
					return new WP_Error( 'unfold_zip', __( 'Symbolic links are not allowed inside the ZIP.', 'unfold' ), array( 'status' => 400 ) );
				}
				$total_size += (int) ( $stat['size'] ?? 0 );
				if ( $total_size > self::MAX_ZIP_BYTES ) {
					$z->close();
					return new WP_Error( 'unfold_size', __( 'The uncompressed ZIP exceeds 16 GB.', 'unfold' ), array( 'status' => 400 ) );
				}
			}
			if ( preg_match( '#^(?:(.*)/)?bag/[^/]+\.db3$#', $n, $m ) ) {
				$found[ $m[1] ?? '' ] = true;
			}
		}
		$z->close();
		if ( ! $found ) {
			return new WP_Error( 'unfold_zip', __( 'No recording found in the ZIP. It should contain the session folder from the car, with bag/bag_0.db3 inside.', 'unfold' ), array( 'status' => 400 ) );
		}
		return array_map( 'strval', array_keys( $found ) );
	}

	public static function queue( $id ) {
		update_post_meta( $id, '_unfold_job', array( 'id' => wp_generate_uuid4(), 'secret' => bin2hex( random_bytes( 24 ) ), 'claimed_at' => 0 ) );
		update_post_meta( $id, '_unfold_state', 'queued' );
		delete_post_meta( $id, '_unfold_error' );
		update_post_meta( $id, '_unfold_progress', array( 'pct' => 0, 'stage' => 'queued' ) );
	}

	public static function rest_retry( WP_REST_Request $r ) {
		$d = self::drive_or_error( $r['id'] );
		if ( is_wp_error( $d ) ) {
			return $d;
		}
		if ( ! self::can_manage_world( $d->post_parent ) ) {
			return new WP_Error( 'unfold_forbidden', __( 'Only the world owner or Lead Instructor can retry this recording.', 'unfold' ), array( 'status' => 403 ) );
		}
		if ( ! self::zip_path( $d->ID ) ) {
			return new WP_Error( 'unfold_nozip', __( 'The recording file is missing. Upload it again.', 'unfold' ), array( 'status' => 409 ) );
		}
		self::queue( $d->ID );
		self::launch();
		return self::drive_payload( get_post( $d->ID ) );
	}

	/* ---------------------------------------------------------------------
	 * Delete
	 * ------------------------------------------------------------------ */

	private static function busy_error() {
		return new WP_Error( 'unfold_busy', __( 'This recording is being built right now. Delete it when it finishes.', 'unfold' ), array( 'status' => 409 ) );
	}

	/** Remove one recording: its post, its outputs and, unless another recording of the same ZIP still needs it, the raw file. */
	public static function delete_drive( $id ) {
		$dir = self::existing_dir( $id, 'drive' );
		// Recordings split from the same ZIP point at the first one's raw.zip: hand the file to the next one.
		$heirs = get_posts( array( 'post_type' => self::DRIVE, 'post_status' => 'any', 'numberposts' => -1, 'fields' => 'ids', 'meta_key' => '_unfold_zip_of', 'meta_value' => $id ) ); // phpcs:ignore WordPress.DB.SlowDBQuery
		if ( $heirs && $dir && is_file( $dir . '/raw.zip' ) ) {
			$heir = array_shift( $heirs );
			rename( $dir . '/raw.zip', self::drive_dir( $heir ) . '/raw.zip' ); // phpcs:ignore WordPress.WP.AlternativeFunctions
			delete_post_meta( $heir, '_unfold_zip_of' );
			foreach ( $heirs as $h ) {
				update_post_meta( $h, '_unfold_zip_of', $heir );
			}
		}
		if ( $dir ) {
			self::rrmdir( $dir );
		}
		wp_delete_post( $id, true );
	}

	public static function rest_delete_drive( WP_REST_Request $r ) {
		$d = self::drive_or_error( $r['id'] );
		if ( is_wp_error( $d ) ) {
			return $d;
		}
		if ( ! self::can_manage_world( $d->post_parent ) ) {
			return new WP_Error( 'unfold_forbidden', __( 'Only the world owner or Lead Instructor can delete this recording.', 'unfold' ), array( 'status' => 403 ) );
		}
		if ( 'processing' === self::state( $d->ID ) ) {
			return self::busy_error();
		}
		$heirs = get_posts( array( 'post_type' => self::DRIVE, 'post_status' => 'any', 'numberposts' => -1, 'fields' => 'ids', 'meta_key' => '_unfold_zip_of', 'meta_value' => $d->ID ) ); // phpcs:ignore WordPress.DB.SlowDBQuery
		foreach ( $heirs as $hid ) {
			if ( 'processing' === self::state( $hid ) ) {
				return self::busy_error();
			}
		}
		$world = (int) $d->post_parent;
		self::delete_drive( $d->ID );
		$w = get_post( $world );
		if ( $w ) {
			$ready = array_filter( self::drives( $world ), static function ( $x ) {
				return 'ready' === self::state( $x->ID ) && 'unaligned' !== (string) get_post_meta( $x->ID, '_unfold_placement', true );
			} );
			$wdir = self::existing_dir( $world, 'world' );
			if ( $wdir ) {
				self::rrmdir( $wdir . '/out' );
			}
			delete_post_meta( $world, '_unfold_merged' );
			if ( count( $ready ) >= 2 ) {
				self::queue_merge( $world, true );
				self::launch();
			} else {
				delete_post_meta( $world, '_unfold_merge_pending' );
				delete_post_meta( $world, '_unfold_merge_job' );
			}
			return self::world_payload( $w );
		}
		return array( 'ok' => true );
	}

	public static function rest_delete_world( WP_REST_Request $r ) {
		$w = self::world_or_error( $r['id'] );
		if ( is_wp_error( $w ) ) {
			return $w;
		}
		if ( ! self::can_manage_world( $w->ID ) ) {
			return new WP_Error( 'unfold_forbidden', __( 'Only the world owner or Lead Instructor can delete this world.', 'unfold' ), array( 'status' => 403 ) );
		}
		$drives = self::drives( $w->ID );
		foreach ( $drives as $d ) {
			if ( 'processing' === self::state( $d->ID ) ) {
				return self::busy_error();
			}
		}
		// Delete the recordings that borrow a ZIP first, so no file gets handed over needlessly.
		usort( $drives, static function ( $a, $b ) {
			return (int) (bool) get_post_meta( $b->ID, '_unfold_zip_of', true ) <=> (int) (bool) get_post_meta( $a->ID, '_unfold_zip_of', true );
		} );
		foreach ( $drives as $d ) {
			self::delete_drive( $d->ID );
		}
		$wdir = self::existing_dir( $w->ID, 'world' );
		if ( $wdir ) {
			self::rrmdir( $wdir );
		}
		wp_delete_post( $w->ID, true );
		return array( 'ok' => true );
	}

	private static function serve_out_file( $dir, $name ) {
		if ( ! preg_match( self::FILE_RE, $name ) ) {
			return new WP_Error( 'unfold_file', 'Unknown file.', array( 'status' => 404 ) );
		}
		$file = $dir . '/' . $name;
		if ( ! is_file( $file ) ) {
			return new WP_Error( 'unfold_file', 'Missing.', array( 'status' => 404 ) );
		}
		$types = array( 'json' => 'application/json', 'png' => 'image/png', 'bin' => 'application/octet-stream' );
		$ext   = pathinfo( $file, PATHINFO_EXTENSION );
		if ( headers_sent() ) {
			return new WP_REST_Response( array( 'file' => $name, 'size' => filesize( $file ) ), 200 );
		}
		while ( ob_get_level() ) {
			ob_end_clean();
		}
		// The browser keeps a copy but asks every time whether it changed (outputs are rebuilt in place).
		$etag = '"' . md5( filemtime( $file ) . ':' . filesize( $file ) ) . '"';
		header( 'Cache-Control: private, no-cache' );
		header( 'ETag: ' . $etag );
		if ( isset( $_SERVER['HTTP_IF_NONE_MATCH'] ) && trim( wp_unslash( $_SERVER['HTTP_IF_NONE_MATCH'] ) ) === $etag ) { // phpcs:ignore WordPress.Security.ValidatedSanitizedInput.InputNotSanitized
			status_header( 304 );
			exit;
		}
		header( 'Content-Type: ' . $types[ $ext ] );
		header( 'Content-Length: ' . filesize( $file ) );
		header( 'X-Content-Type-Options: nosniff' );
		readfile( $file ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		exit;
	}

	public static function rest_file( WP_REST_Request $r ) {
		$d = self::drive_or_error( $r['id'] );
		if ( is_wp_error( $d ) ) {
			return $d;
		}
		if ( 'ready' !== self::state( $d->ID ) && ! current_user_can( Unfold_Accounts::CAP_REVIEW ) ) {
			return new WP_Error( 'unfold_file', 'Missing.', array( 'status' => 404 ) );
		}
		return self::serve_out_file( self::out_dir( $d->ID ), (string) $r->get_param( 'name' ) );
	}

	public static function rest_world_file( WP_REST_Request $r ) {
		$w = self::world_or_error( $r['id'] );
		if ( is_wp_error( $w ) ) {
			return $w;
		}
		return self::serve_out_file( self::world_out_dir( $w->ID ), (string) $r->get_param( 'name' ) );
	}

	/* ---------------------------------------------------------------------
	 * Worker
	 * ------------------------------------------------------------------ */

	public static function worker_next() {
		update_option( 'unfold_world_worker_seen', time(), false );
		$job = self::claim();
		return $job ? $job : new WP_REST_Response( null, 204 );
	}

	private static function atomic_claim_drive_state( $post_id, $expected_state ) {
		global $wpdb;
		if ( isset( $wpdb ) && method_exists( $wpdb, 'query' ) ) {
			$updated = $wpdb->query(
				$wpdb->prepare(
					"UPDATE {$wpdb->postmeta} SET meta_value = %s WHERE post_id = %d AND meta_key = %s AND meta_value = %s",
					'processing',
					absint( $post_id ),
					'_unfold_state',
					(string) $expected_state
				)
			);
			if ( 1 !== (int) $updated ) {
				return false;
			}
			wp_cache_delete( $post_id, 'post_meta' );
			return true;
		}
		update_post_meta( $post_id, '_unfold_state', 'processing' );
		return true;
	}

	/** Claim the oldest waiting recording (or one whose worker went silent). Returns the job, or null. */
	public static function claim() {
		$query = static function ( $state ) {
			return get_posts( array(
				'post_type'   => self::DRIVE,
				'post_status' => 'publish',
				'numberposts' => 20,
				'orderby'     => 'date',
				'order'       => 'ASC',
				'fields'      => 'ids',
				'meta_query'  => array( array( 'key' => '_unfold_state', 'value' => $state ) ), // phpcs:ignore WordPress.DB.SlowDBQuery
			) );
		};
		foreach ( array( 'queued', 'processing' ) as $target_state ) {
			foreach ( $query( $target_state ) as $id ) {
				$job = get_post_meta( $id, '_unfold_job', true );
				if ( ! is_array( $job ) || empty( $job['id'] ) || ! self::zip_path( $id ) ) {
					continue;
				}
				if ( 'processing' === $target_state ) {
					$prog = get_post_meta( $id, '_unfold_progress', true );
					$seen = max( (int) ( $job['claimed_at'] ?? 0 ), (int) ( $prog['at'] ?? 0 ) );
					if ( time() - $seen < self::CLAIM_TIMEOUT ) {
						continue;
					}
					if ( ! self::atomic_claim_drive_state( $id, 'processing' ) ) {
						continue;
					}
					$job['id']     = wp_generate_password( 24, false, false );
					$job['secret'] = bin2hex( random_bytes( 24 ) );
				} else {
					if ( ! self::atomic_claim_drive_state( $id, 'queued' ) ) {
						continue;
					}
					if ( empty( $job['secret'] ) ) {
						$job['secret'] = bin2hex( random_bytes( 24 ) );
					}
				}
				$job['claimed_at'] = time();
				update_post_meta( $id, '_unfold_job', $job );
				$d      = get_post( $id );
				$others = array();
				foreach ( self::drives( $d->post_parent ) as $o ) {
					if ( $o->ID !== $id && 'ready' === self::state( $o->ID ) ) {
						$others[] = array( 'drive_id' => $o->ID, 'out_dir' => self::out_dir( $o->ID ), 'T' => self::transform( $o->ID ), 'placement' => (string) get_post_meta( $o->ID, '_unfold_placement', true ) );
					}
				}
				return array(
					'type'          => 'drive',
					'drive_id'      => $id,
					'job_id'        => $job['id'],
					'job_secret'    => $job['secret'],
					'world_id'      => (int) $d->post_parent,
					'world_out_dir' => self::world_out_dir( $d->post_parent ),
					'name'          => self::plain_title( $d ),
					'session'       => (string) get_post_meta( $id, '_unfold_session', true ), // Folder inside the ZIP ('' = root).
					// The worker runs on the same machine for now; zip_url is there for a remote one.
					'zip_path'      => self::zip_path( $id ),
					'zip_url'       => rest_url( Unfold_Rest::NS . '/worker/drives/' . $id . '/zip' ),
					'out_dir'       => self::out_dir( $id ),
					'others'        => $others,
					'site'          => home_url(),
				);
			}
		}
		$merges = get_posts( array(
			'post_type'   => self::WORLD,
			'post_status' => array( 'publish', 'draft' ),
			'numberposts' => 10,
			'orderby'     => 'date',
			'order'       => 'ASC',
			'fields'      => 'ids',
			'meta_query'  => array( array( 'key' => '_unfold_merge_pending', 'compare' => 'EXISTS' ) ), // phpcs:ignore WordPress.DB.SlowDBQuery
		) );
		foreach ( $merges as $wid ) {
			$job  = get_post_meta( $wid, '_unfold_merge_job', true );
			$busy = false;
			foreach ( self::drives( $wid ) as $d ) {
				if ( in_array( self::state( $d->ID ), array( 'queued', 'processing' ), true ) ) {
					$busy = true;
					break;
				}
			}
			$claimed_at = (int) ( $job['claimed_at'] ?? 0 );
			if ( $busy || ! is_array( $job ) || empty( $job['id'] ) || ( $claimed_at > 0 && time() - $claimed_at < self::CLAIM_TIMEOUT ) ) {
				continue;
			}
			$prev_raw = get_post_meta( $wid, '_unfold_merge_job', true );
			if ( $claimed_at > 0 ) {
				$job['id']     = wp_generate_uuid4();
				$job['secret'] = bin2hex( random_bytes( 24 ) );
			} elseif ( empty( $job['secret'] ) ) {
				$job['secret'] = bin2hex( random_bytes( 24 ) );
			}
			$job['claimed_at'] = time();
			global $wpdb;
			if ( isset( $wpdb ) && method_exists( $wpdb, 'query' ) ) {
				$updated = $wpdb->query(
					$wpdb->prepare(
						"UPDATE {$wpdb->postmeta} SET meta_value = %s WHERE post_id = %d AND meta_key = %s AND meta_value = %s",
						maybe_serialize( $job ),
						absint( $wid ),
						'_unfold_merge_job',
						maybe_serialize( $prev_raw )
					)
				);
				if ( 1 !== (int) $updated ) {
					continue;
				}
				wp_cache_delete( $wid, 'post_meta' );
			} else {
				update_post_meta( $wid, '_unfold_merge_job', $job );
			}
			$drv_list = array();
			foreach ( self::drives( $wid ) as $d ) {
				if ( 'ready' === self::state( $d->ID ) ) {
					$drv_list[] = array(
						'drive_id'  => $d->ID,
						'out_dir'   => self::out_dir( $d->ID ),
						'T'         => self::transform( $d->ID ),
						'placement' => (string) get_post_meta( $d->ID, '_unfold_placement', true ),
					);
				}
			}
			return array(
				'type'          => 'merge',
				'world_id'      => $wid,
				'job_id'        => $job['id'],
				'job_secret'    => $job['secret'],
				'world_out_dir' => self::world_out_dir( $wid ),
				'relink'        => 'relink' === get_post_meta( $wid, '_unfold_merge_pending', true ),
				'drives'        => $drv_list,
				'site'          => home_url(),
			);
		}
		return null;
	}

	/**
	 * Start the worker for the next waiting recording, right after an upload (no polling).
	 * Needs UNFOLD_WORLD_PYTHON and UNFOLD_WORLD_WORKER in wp-config.php. One recording at a time:
	 * when it finishes, worker_result() starts the next one.
	 */
	public static function launch() {
		$is_win = ( 'Windows' === PHP_OS_FAMILY );
		if ( ! defined( 'UNFOLD_WORLD_PYTHON' ) || ! defined( 'UNFOLD_WORLD_WORKER' ) ) {
			return false;
		}
		if ( $is_win ? ! function_exists( 'popen' ) : ! function_exists( 'exec' ) ) {
			return false;
		}
		// When PHP may only read inside the site (open_basedir, as on WordPress Studio), it cannot
		// look at the Python files, but it can still start them; check them only when it can see them.
		if ( '' === (string) ini_get( 'open_basedir' ) && ( ! is_file( UNFOLD_WORLD_PYTHON ) || ! is_file( UNFOLD_WORLD_WORKER ) ) ) {
			return false;
		}
		$busy = get_posts( array( 'post_type' => self::DRIVE, 'post_status' => 'publish', 'numberposts' => 50, 'fields' => 'ids', 'meta_key' => '_unfold_state', 'meta_value' => 'processing' ) ); // phpcs:ignore WordPress.DB.SlowDBQuery
		foreach ( $busy as $bid ) {
			$prog = get_post_meta( $bid, '_unfold_progress', true );
			$job  = get_post_meta( $bid, '_unfold_job', true );
			if ( time() - max( (int) ( $prog['at'] ?? 0 ), (int) ( $job['claimed_at'] ?? 0 ) ) < 600 ) {
				return false; // Still working on one.
			}
		}
		$merges = get_posts( array( 'post_type' => self::WORLD, 'post_status' => array( 'publish', 'draft' ), 'numberposts' => 20, 'fields' => 'ids', 'meta_key' => '_unfold_merge_pending', 'meta_compare' => 'EXISTS' ) ); // phpcs:ignore WordPress.DB.SlowDBQuery
		foreach ( $merges as $wid ) {
			$mjob = get_post_meta( $wid, '_unfold_merge_job', true );
			$cat  = is_array( $mjob ) ? (int) ( $mjob['claimed_at'] ?? 0 ) : 0;
			if ( $cat > 0 && time() - $cat < 600 ) {
				return false; // Active merge in progress.
			}
		}
		$job = self::claim();
		if ( ! $job ) {
			return false;
		}
		$dir  = 'merge' === ( $job['type'] ?? 'drive' ) ? self::world_dir( $job['world_id'] ) : self::drive_dir( $job['drive_id'] );
		$file = $dir . '/job.json';
		file_put_contents( $file, wp_json_encode( $job ) ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		update_option( 'unfold_world_worker_seen', time(), false );
		if ( $is_win ) {
			$q   = static function ( $a ) {
				return '"' . str_replace( array( '"', '&', '|', '<', '>', '^', '%' ), '', (string) $a ) . '"';
			};
			$cmd = $q( UNFOLD_WORLD_PYTHON ) . ' -u ' . $q( UNFOLD_WORLD_WORKER ) . ' --job ' . $q( $file ) . ' > ' . $q( $dir . '/worker.log' ) . ' 2>&1';
			pclose( popen( 'start "" /B cmd /C "' . $cmd . '"', 'r' ) ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		} else {
			$cmd = escapeshellarg( UNFOLD_WORLD_PYTHON ) . ' -u ' . escapeshellarg( UNFOLD_WORLD_WORKER ) . ' --job ' . escapeshellarg( $file ) . ' > ' . escapeshellarg( $dir . '/worker.log' ) . ' 2>&1';
			exec( 'nohup ' . $cmd . ' &' ); // phpcs:ignore WordPress.PHP.DiscouragedPHPFunctions
		}
		return true;
	}

	private static function job_ok( $id, $job_id ) {
		$job = get_post_meta( $id, '_unfold_job', true );
		return is_array( $job ) && ! empty( $job['id'] ) && (int) ( $job['claimed_at'] ?? 0 ) > 0 && hash_equals( (string) $job['id'], (string) $job_id ) && 'processing' === self::state( $id );
	}

	public static function worker_zip( WP_REST_Request $r ) {
		$id   = (int) $r['id'];
		$file = self::zip_path( $id );
		if ( ! self::job_ok( $id, (string) $r->get_param( 'job' ) ) || ! $file ) {
			return new WP_Error( 'unfold_job', 'Job not active.', array( 'status' => 409 ) );
		}
		if ( function_exists( 'set_time_limit' ) ) {
			@set_time_limit( 0 ); // phpcs:ignore Squiz.PHP.DiscouragedFunctions,WordPress.PHP.NoSilencedErrors
		}
		while ( ob_get_level() ) {
			ob_end_clean();
		}
		nocache_headers();
		header( 'Content-Type: application/zip' );
		header( 'Content-Length: ' . filesize( $file ) );
		$fh = fopen( $file, 'rb' ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		if ( $fh ) {
			while ( ! feof( $fh ) ) {
				echo fread( $fh, 1048576 ); // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped,WordPress.WP.AlternativeFunctions
				flush();
			}
			fclose( $fh ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		}
		exit;
	}

	public static function worker_progress( WP_REST_Request $r ) {
		$id = (int) $r['id'];
		$b  = $r->get_json_params();
		if ( ! self::job_ok( $id, (string) ( $b['job_id'] ?? '' ) ) ) {
			return new WP_Error( 'unfold_job', 'Job not active.', array( 'status' => 409 ) );
		}
		update_option( 'unfold_world_worker_seen', time(), false );
		update_post_meta( $id, '_unfold_progress', array( 'pct' => max( 0, min( 100, (int) ( $b['pct'] ?? 0 ) ) ), 'stage' => sanitize_text_field( (string) ( $b['stage'] ?? '' ) ), 'at' => time() ) );
		return array( 'ok' => true );
	}

	public static function worker_result( WP_REST_Request $r ) {
		$id = (int) $r['id'];
		$b  = $r->get_json_params();
		if ( ! self::job_ok( $id, (string) ( $b['job_id'] ?? '' ) ) ) {
			return new WP_Error( 'unfold_job', 'Job not active.', array( 'status' => 409 ) );
		}
		update_option( 'unfold_world_worker_seen', time(), false );
		if ( ! empty( $b['error'] ) ) {
			update_post_meta( $id, '_unfold_state', 'failed' );
			update_post_meta( $id, '_unfold_error', sanitize_text_field( mb_substr( (string) $b['error'], 0, 500 ) ) );
			self::launch();
			return array( 'ok' => true );
		}
		if ( ! is_file( self::out_dir( $id ) . '/map.bin' ) || ! is_file( self::out_dir( $id ) . '/path.json' ) ) {
			update_post_meta( $id, '_unfold_state', 'failed' );
			update_post_meta( $id, '_unfold_error', 'The worker finished but the map files are missing.' );
			return new WP_Error( 'unfold_files', 'Missing outputs.', array( 'status' => 400 ) );
		}
		$t = $b['T'] ?? null;
		if ( is_array( $t ) && 16 === count( $t ) ) {
			update_post_meta( $id, '_unfold_T', array_map( 'floatval', $t ) );
		}
		update_post_meta( $id, '_unfold_placement', sanitize_key( (string) ( $b['placement'] ?? 'origin' ) ) );
		update_post_meta( $id, '_unfold_summary', is_array( $b['summary'] ?? null ) ? self::sanitize_meta_tree( $b['summary'] ) : array() );
		update_post_meta( $id, '_unfold_progress', array( 'pct' => 100, 'stage' => 'ready', 'at' => time() ) );
		update_post_meta( $id, '_unfold_state', 'ready' );
		self::purge_raw_zip_if_done( $id );
		if ( ! empty( $b['merged'] ) && is_array( $b['merged'] ) && empty( $b['merged']['error'] ) ) {
			$wid = (int) wp_get_post_parent_id( $id );
			if ( $wid ) {
				update_post_meta( $wid, '_unfold_merged', self::sanitize_meta_tree( $b['merged'] ) );
				delete_post_meta( $wid, '_unfold_merge_pending' );
			}
		}
		self::launch();
		return array( 'ok' => true );
	}

	public static function worker_merged( WP_REST_Request $r ) {
		$wid = (int) $r['id'];
		$b   = $r->get_json_params();
		$job = get_post_meta( $wid, '_unfold_merge_job', true );
		if ( self::WORLD !== get_post_type( $wid ) || ! is_array( $job ) || empty( $job['id'] ) || (int) ( $job['claimed_at'] ?? 0 ) <= 0 || ! hash_equals( (string) $job['id'], (string) ( $b['job_id'] ?? '' ) ) ) {
			return new WP_Error( 'unfold_job', 'Merge job not active.', array( 'status' => 409 ) );
		}
		update_option( 'unfold_world_worker_seen', time(), false );
		delete_post_meta( $wid, '_unfold_merge_pending' );
		delete_post_meta( $wid, '_unfold_merge_job' );
		if ( ! empty( $b['updates'] ) && is_array( $b['updates'] ) ) {
			foreach ( $b['updates'] as $did => $u ) {
				$did = absint( $did );
				if ( $did && (int) wp_get_post_parent_id( $did ) === $wid ) {
					if ( ! empty( $u['T'] ) && is_array( $u['T'] ) && 16 === count( $u['T'] ) ) {
						update_post_meta( $did, '_unfold_T', array_map( 'floatval', $u['T'] ) );
					}
					if ( ! empty( $u['placement'] ) ) {
						update_post_meta( $did, '_unfold_placement', sanitize_key( (string) $u['placement'] ) );
					}
					if ( ! empty( $u['link'] ) && is_array( $u['link'] ) ) {
						$sum = get_post_meta( $did, '_unfold_summary', true );
						$sum = is_array( $sum ) ? $sum : array();
						$sum['link'] = self::sanitize_meta_tree( $u['link'] );
						update_post_meta( $did, '_unfold_summary', $sum );
					}
				}
			}
		}
		if ( ! empty( $b['merged'] ) && is_array( $b['merged'] ) && empty( $b['merged']['error'] ) ) {
			update_post_meta( $wid, '_unfold_merged', self::sanitize_meta_tree( $b['merged'] ) );
		}
		self::launch();
		return array( 'ok' => true );
	}

	/**
	 * Delete the raw recording ZIP once every drive derived from it is ready.
	 * Subsequent sessions and world merges only read the processed out/ directories
	 * (map.bin, plan.bin, path.json, mesh), so raw.zip is no longer needed.
	 */
	public static function purge_raw_zip_if_done( $drive_id ) {
		$owner_id = (int) get_post_meta( $drive_id, '_unfold_zip_of', true );
		if ( ! $owner_id ) {
			$owner_id = (int) $drive_id;
		}
		$zip = Unfold_Workflow::private_root() . '/worlds/drive-' . absint( $owner_id ) . '/raw.zip';
		if ( ! is_file( $zip ) ) {
			return false;
		}
		$shared = get_posts(
			array(
				'post_type'   => self::DRIVE,
				'post_status' => 'any',
				'numberposts' => -1,
				'fields'      => 'ids',
				'meta_key'    => '_unfold_zip_of',
				'meta_value'  => $owner_id,
			)
		); // phpcs:ignore WordPress.DB.SlowDBQuery
		$all_ids = array_unique( array_merge( array( $owner_id ), array_map( 'intval', $shared ) ) );
		foreach ( $all_ids as $did ) {
			if ( 'ready' !== self::state( $did ) ) {
				return false;
			}
		}
		wp_delete_file( $zip );
		return ! is_file( $zip );
	}

	private static function rrmdir( $dir ) {
		if ( ! is_dir( $dir ) ) {
			return;
		}
		foreach ( new RecursiveIteratorIterator( new RecursiveDirectoryIterator( $dir, FilesystemIterator::SKIP_DOTS ), RecursiveIteratorIterator::CHILD_FIRST ) as $f ) {
			$f->isDir() ? rmdir( $f->getPathname() ) : unlink( $f->getPathname() ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		}
		rmdir( $dir ); // phpcs:ignore WordPress.WP.AlternativeFunctions
	}
}
