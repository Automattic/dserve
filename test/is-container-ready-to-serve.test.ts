import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock( '../src/health', () => ( {
	pollUntilHealthy: vi.fn().mockResolvedValue( 'healthy' ),
	probeContainerHealth: vi.fn(),
} ) );

describe( 'isContainerReadyToServe', () => {
	const runningContainer: any = {
		Id: 'container-id',
		Image: 'dserve-wpcalypso:feedface',
		State: 'running',
		Ports: [ { PublicPort: 12345 } ],
		Labels: { calypsoEnvironment: 'calypso' },
	};

	const mockHealthGate = ( healthGateEnabled: boolean ) =>
		vi.doMock( '../src/config', async importOriginal => {
			const actual = await importOriginal< typeof import( '../src/config' ) >();
			return {
				...actual,
				config: {
					...actual.config,
					build: { ...actual.config.build, healthGateEnabled },
				},
			};
		} );

	beforeEach( () => {
		vi.resetModules();

		vi.doMock( '../src/logger', () => ( {
			l: {
				info: vi.fn(),
				warn: vi.fn(),
				error: vi.fn(),
			},
		} ) );
	} );

	test( 'when the health gate is enabled, delegates to isContainerHealthy (false if not yet healthy)', async () => {
		mockHealthGate( true );

		const { isContainerReadyToServe, state } = await import( '../src/api' );
		state.containers = new Map( [ [ runningContainer.Id, runningContainer ] ] );
		state.healthyContainers = new Set();
		state.probingContainers = new Set();

		expect( isContainerReadyToServe( 'feedface', 'calypso' ) ).toBe( false );
	} );

	test( 'when the health gate is enabled, returns true once the container is marked healthy', async () => {
		mockHealthGate( true );

		const { isContainerReadyToServe, markContainerHealthy, state } = await import( '../src/api' );
		state.containers = new Map( [ [ runningContainer.Id, runningContainer ] ] );
		state.healthyContainers = new Set();
		state.probingContainers = new Set();
		markContainerHealthy( runningContainer.Id );

		expect( isContainerReadyToServe( 'feedface', 'calypso' ) ).toBe( true );
	} );

	test( 'when the health gate is disabled, returns true for any running container regardless of healthy state', async () => {
		mockHealthGate( false );

		const { isContainerReadyToServe, state } = await import( '../src/api' );
		state.containers = new Map( [ [ runningContainer.Id, runningContainer ] ] );
		state.healthyContainers = new Set();
		state.probingContainers = new Set();

		expect( isContainerReadyToServe( 'feedface', 'calypso' ) ).toBe( true );
	} );

	test( 'when the health gate is disabled, still returns false when the container is not running', async () => {
		mockHealthGate( false );

		const { isContainerReadyToServe, state } = await import( '../src/api' );
		state.containers = new Map();
		state.healthyContainers = new Set();
		state.probingContainers = new Set();

		expect( isContainerReadyToServe( 'feedface', 'calypso' ) ).toBe( false );
	} );
} );
