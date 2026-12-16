import { describe, expect, it, vi } from 'vitest';

import { config, envContainerConfig } from '../src/config';

describe( 'DSERVE_HEALTH_GATE_ENABLED', () => {
	it.each( [
		[ undefined, true ],
		[ 'true', true ],
		[ 'False', true ],
		[ 'false', false ],
		[ '0', true ],
	] )( 'reads %s at import (gate enabled: %s)', async ( value, enabled ) => {
		vi.stubEnv( 'DSERVE_HEALTH_GATE_ENABLED', value );
		vi.resetModules();
		try {
			const { config } = await import( '../src/config' );
			expect( config.build.healthGateEnabled ).toBe( enabled );
		} finally {
			vi.unstubAllEnvs();
			vi.resetModules();
		}
	} );
} );

describe( 'envContainerConfig', () => {
	it.each( [
		[ 'calypso', 'horizon' ],
		[ 'jetpack', 'jetpack-cloud-horizon' ],
		[ 'a8c-for-agencies', 'a8c-for-agencies-horizon' ],
		[ 'dashboard', 'dashboard-horizon' ],
		[ 'dashboard-a4a', 'dashboard-horizon' ],
	] )( 'runs the %s env with the %s config', ( env, calypsoEnv ) => {
		expect( envContainerConfig( env as any ).Env ).toEqual( [
			`NODE_ENV=${ calypsoEnv }`,
			`CALYPSO_ENV=${ calypsoEnv }`,
		] );
	} );

	it( 'covers every configured env', () => {
		expect( config.envs ).toEqual( [
			'calypso',
			'jetpack',
			'a8c-for-agencies',
			'dashboard',
			'dashboard-a4a',
		] );
	} );

	it( 'falls back to the horizon config for unknown envs', () => {
		expect( envContainerConfig( 'unknown' as any ).Env ).toEqual( [
			'NODE_ENV=horizon',
			'CALYPSO_ENV=horizon',
		] );
	} );
} );
