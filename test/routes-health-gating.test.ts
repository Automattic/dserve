import { describe, expect, test } from 'vitest';

import { decideRouteAction } from '../src/route-actions';

describe( 'decideRouteAction', () => {
	const baseFacts = {
		hasLocally: true,
		isCurrentlyBuilding: false,
		isRunning: true,
		isHealthy: true,
		shouldReset: false,
	};

	test( 'proxies when container is running and healthy', () => {
		expect( decideRouteAction( baseFacts ) ).toEqual( { kind: 'proxy' } );
	} );

	test( 'reports not-ready when the container is running but unhealthy', () => {
		expect( decideRouteAction( { ...baseFacts, isHealthy: false } ) ).toEqual( { kind: 'not-ready' } );
	} );

	test( 'reports "build in progress" when building', () => {
		expect(
			decideRouteAction( {
				...baseFacts,
				hasLocally: false,
				isCurrentlyBuilding: true,
				isRunning: false,
				isHealthy: false,
			} )
		).toEqual( { kind: 'show-build-log' } );
	} );

	test( 'enqueues build when nothing is built and nothing is in progress', () => {
		expect(
			decideRouteAction( {
				...baseFacts,
				hasLocally: false,
				isCurrentlyBuilding: false,
				isRunning: false,
				isHealthy: false,
			} )
		).toEqual( { kind: 'enqueue-build' } );
	} );

	test( 'starts the container when image exists but no container is running', () => {
		expect(
			decideRouteAction( {
				...baseFacts,
				isRunning: false,
				isHealthy: false,
			} )
		).toEqual( { kind: 'start-container' } );
	} );

	test( 'honors reset intent regardless of other state', () => {
		expect(
			decideRouteAction( { ...baseFacts, shouldReset: true } )
		).toEqual( { kind: 'reset' } );
	} );

	test( 'honors reset intent over not-ready when running and unhealthy', () => {
		expect(
			decideRouteAction( {
				...baseFacts,
				isRunning: true,
				isHealthy: false,
				shouldReset: true,
			} )
		).toEqual( { kind: 'reset' } );
	} );
} );
