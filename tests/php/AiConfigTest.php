<?php

use PHPUnit\Framework\TestCase;

final class AiConfigTest extends TestCase {

	protected function setUp(): void {
		$GLOBALS['unfold_test_options']   = array();
		$GLOBALS['unfold_test_user_meta'] = array();
		$GLOBALS['unfold_test_post_meta'] = array();
		$GLOBALS['unfold_test_posts']     = array();
	}

	public function test_encrypt_and_decrypt_secret_roundtrip(): void {
		$this->assertSame( '', Unfold_AI::encrypt_secret( '' ) );
		$this->assertSame( '', Unfold_AI::encrypt_secret( '   ' ) );
		$this->assertSame( '', Unfold_AI::decrypt_secret( '' ) );

		$plain  = 'demo-secret-value-9876';
		$cipher = Unfold_AI::encrypt_secret( $plain );
		$this->assertNotSame( $plain, $cipher );
		$this->assertNotSame( '', $cipher );
		$this->assertSame( $plain, Unfold_AI::decrypt_secret( $cipher ) );
		$this->assertSame( '9876', Unfold_AI::key_hint( $plain ) );
	}

	public function test_save_user_config_persists_preserves_and_clears_key_safely(): void {
		$cfg = Unfold_AI::save_user_config(
			42,
			array(
				'mode'     => 'byok',
				'provider' => 'openai_compat',
				'model'    => 'llama-3.3-70b-versatile',
				'base_url' => 'https://api.groq.com/openai/v1/',
				'api_key'  => 'demo-user-value-1234',
			)
		);

		$this->assertSame( 'byok', $cfg['mode'] );
		$this->assertSame( 'openai_compat', $cfg['provider'] );
		$this->assertSame( 'https://api.groq.com/openai/v1', $cfg['base_url'] );
		$this->assertTrue( $cfg['has_key'] );
		$this->assertSame( '1234', $cfg['key_hint'] );
		$this->assertArrayNotHasKey( 'api_key', $cfg );
		$this->assertArrayNotHasKey( 'api_key_enc', $cfg );

		// Blank api_key preserves the previously saved key.
		$cfg2 = Unfold_AI::save_user_config(
			42,
			array(
				'mode'     => 'byok',
				'provider' => 'openai_compat',
				'model'    => 'mixtral-8x7b-32768',
			)
		);
		$this->assertTrue( $cfg2['has_key'] );
		$this->assertSame( '1234', $cfg2['key_hint'] );
		$this->assertSame( 'mixtral-8x7b-32768', $cfg2['model'] );

		// clear_key removes the saved key permanently.
		$cfg3 = Unfold_AI::save_user_config( 42, array( 'clear_key' => true ) );
		$this->assertFalse( $cfg3['has_key'] );
		$this->assertSame( '', $cfg3['key_hint'] );

		// Switching providers without a new key clears the previous provider's key.
		Unfold_AI::save_user_config(
			42,
			array(
				'mode'     => 'byok',
				'provider' => 'gemini',
				'model'    => 'gemini-4-hydrogen',
				'api_key'  => 'demo-gemini-value-9999',
			)
		);
		$cfg4 = Unfold_AI::save_user_config(
			42,
			array(
				'mode'     => 'byok',
				'provider' => 'anthropic',
				'model'    => 'claude-sonnet-4-6',
			)
		);
		$this->assertFalse( $cfg4['has_key'] );
		$this->assertSame( '', $cfg4['key_hint'] );
	}

	public function test_public_presets_returns_only_enabled_and_omits_keys(): void {
		$presets = Unfold_AI::raw_presets();
		$presets['lab_gemini']['enabled']     = true;
		$presets['lab_gemini']['api_key_enc'] = Unfold_AI::encrypt_secret( 'demo-lab-value-9999' );
		$presets['lab_gemini']['key_hint']    = '9999';
		$presets['lab_ollama']['enabled']     = false;
		Unfold_AI::save_presets( $presets );

		$pub = Unfold_AI::public_presets();
		$this->assertCount( 1, $pub );
		$this->assertSame( 'lab_gemini', $pub[0]['id'] );
		$this->assertArrayNotHasKey( 'api_key', $pub[0] );
		$this->assertArrayNotHasKey( 'api_key_enc', $pub[0] );
	}

	public function test_resolve_for_job_defaults_to_byok_gemini_without_quick_extract(): void {
		$presets = Unfold_AI::raw_presets();
		$presets['lab_gemini']['enabled']     = true;
		$presets['lab_gemini']['api_key_enc'] = Unfold_AI::encrypt_secret( 'demo-preset-value-5555' );
		Unfold_AI::save_presets( $presets );

		Unfold_AI::save_user_config(
			7,
			array(
				'mode'     => 'byok',
				'provider' => 'gemini',
				'model'    => 'gemini-3.1-pro',
				'api_key'  => 'demo-student-value-7777',
			)
		);

		// Legacy/unknown mode such as 'quick' falls back cleanly to BYOK Gemini.
		$choice = Unfold_AI::save_project_choice( 101, array( 'mode' => 'quick' ), 7 );
		$this->assertSame( 'byok', $choice['mode'] );
		$q = Unfold_AI::resolve_for_job( 101 );
		$this->assertSame( 'gemini', $q['provider'] );
		$this->assertSame( 'gemini-3.1-pro', $q['model'] );
		$this->assertSame( 'demo-student-value-7777', $q['api_key'] );

		// Fresh user without saved config defaults to Gemini BYOK.
		$fresh = Unfold_AI::get_user_config( 999 );
		$this->assertSame( 'byok', $fresh['mode'] );
		$this->assertSame( 'gemini', $fresh['provider'] );
		$this->assertSame( 'gemini-4-hydrogen', $fresh['model'] );

		// Built-in Lab Preset.
		Unfold_AI::save_project_choice( 102, array( 'mode' => 'preset', 'preset_id' => 'lab_gemini' ), 7 );
		$p = Unfold_AI::resolve_for_job( 102 );
		$this->assertSame( 'gemini', $p['provider'] );
		$this->assertSame( 'demo-preset-value-5555', $p['api_key'] );

		// User BYOK snapshots choice at queue time.
		Unfold_AI::save_project_choice( 103, array( 'mode' => 'byok' ), 7 );
		Unfold_AI::save_user_config( 7, array( 'mode' => 'byok', 'provider' => 'ollama', 'model' => 'qwen3:8b' ) );
		$b = Unfold_AI::resolve_for_job( 103 );
		$this->assertSame( 'gemini', $b['provider'] );
		$this->assertSame( 'gemini-3.1-pro', $b['model'] );
		$this->assertFalse( $b['use_server_key'] );
		$this->assertSame( '', $b['api_key'] );
	}

	public function test_curated_models_and_fetch_models_fallback(): void {
		$this->assertArrayHasKey( 'gemini', Unfold_AI::CURATED_MODELS );
		$this->assertArrayHasKey( 'openai_compat', Unfold_AI::CURATED_MODELS );

		$res = Unfold_AI::fetch_models( 'gemini', '', '' );
		$this->assertFalse( $res['live'] );
		$this->assertSame( Unfold_AI::CURATED_MODELS['gemini'], $res['models'] );
	}

	public function test_is_supported_gemini_model_filters_below_3_1(): void {
		$this->assertTrue( Unfold_AI::is_supported_gemini_model( 'gemini-4-hydrogen' ) );
		$this->assertTrue( Unfold_AI::is_supported_gemini_model( 'gemini-3.1-pro-preview' ) );
		$this->assertTrue( Unfold_AI::is_supported_gemini_model( 'gemini-3.1-flash-lite-preview' ) );
		$this->assertTrue( Unfold_AI::is_supported_gemini_model( 'gemini-3.5-pro' ) );

		$this->assertFalse( Unfold_AI::is_supported_gemini_model( 'gemini-3.0-pro' ) );
		$this->assertFalse( Unfold_AI::is_supported_gemini_model( 'gemini-2.5-pro' ) );
		$this->assertFalse( Unfold_AI::is_supported_gemini_model( 'gemini-2.5-flash' ) );
		$this->assertFalse( Unfold_AI::is_supported_gemini_model( 'gemini-2.0-flash' ) );
		$this->assertFalse( Unfold_AI::is_supported_gemini_model( 'gemini-1.5-pro' ) );
		$this->assertFalse( Unfold_AI::is_supported_gemini_model( 'gemini-embedding-001' ) );
	}
}
