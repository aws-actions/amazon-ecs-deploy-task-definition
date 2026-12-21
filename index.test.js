const run = require('.');
const core = require('@actions/core');
const { CodeDeploy, waitUntilDeploymentSuccessful } = require('@aws-sdk/client-codedeploy');
const { ECS, waitUntilServicesStable, waitUntilTasksStopped } = require('@aws-sdk/client-ecs');
const fs = require('fs');
const path = require('path');

jest.mock('@actions/core');
jest.mock('fs', () => ({
    promises: { access: jest.fn() },
    readFileSync: jest.fn(),
    constants: {
        O_CREATE: jest.fn()
    }
}));

const mockEcsRegisterTaskDef = jest.fn();
const mockEcsUpdateService = jest.fn();
const mockEcsDescribeServices = jest.fn();
const mockCodeDeployCreateDeployment = jest.fn();
const mockCodeDeployGetDeploymentGroup = jest.fn();
const mockRunTask = jest.fn();
const mockWaitUntilTasksStopped = jest.fn().mockRejectedValue(new Error('failed'));
const mockEcsDescribeTasks = jest.fn();
const config = {
    region: () => Promise.resolve('fake-region'),
};

jest.mock('@aws-sdk/client-codedeploy');
jest.mock('@aws-sdk/client-ecs');

const EXPECTED_DEFAULT_WAIT_TIME = 30;
const EXPECTED_CODE_DEPLOY_DEPLOYMENT_READY_WAIT_TIME = 60;
const EXPECTED_CODE_DEPLOY_TERMINATION_WAIT_TIME = 30;

describe('Deploy to ECS', () => {

    const mockEcsClient = {
        config,
        registerTaskDefinition: mockEcsRegisterTaskDef,
        updateService: mockEcsUpdateService,
        describeServices: mockEcsDescribeServices,
        describeTasks: mockEcsDescribeTasks,
        runTask: mockRunTask,
        waitUntilTasksStopped: mockWaitUntilTasksStopped
    };

    const mockCodeDeployClient = {
        config,
        createDeployment: mockCodeDeployCreateDeployment,
        getDeploymentGroup: mockCodeDeployGetDeploymentGroup
    };

    beforeEach(() => {
        jest.clearAllMocks();

        core.getInput = jest
            .fn()
            .mockReturnValueOnce('task-definition.json') // task-definition
            .mockReturnValueOnce('') // task-definition-arn
            .mockReturnValueOnce('service-456')          // service
            .mockReturnValueOnce('cluster-789')          // cluster
            .mockReturnValueOnce('3');                   // max-retries

        process.env = Object.assign(process.env, { GITHUB_WORKSPACE: __dirname });

        fs.readFileSync.mockImplementation((pathInput, encoding) => {
            if (encoding != 'utf8') {
                throw new Error(`Wrong encoding ${encoding}`);
            }

            if (pathInput == path.join(process.env.GITHUB_WORKSPACE, 'appspec.yaml')) {
                return `
                Resources:
                - TargetService:
                    Type: AWS::ECS::Service
                    Properties:
                      TaskDefinition: helloworld
                      LoadBalancerInfo:
                        ContainerName: web
                        ContainerPort: 80`;
            }

            if (pathInput == path.join(process.env.GITHUB_WORKSPACE, 'task-definition.json')) {
                return JSON.stringify({ family: 'task-def-family' });
            }

            throw new Error(`Unknown path ${pathInput}`);
        });

        mockEcsRegisterTaskDef.mockImplementation(
            () => Promise.resolve({ taskDefinition: { taskDefinitionArn: 'task:def:arn' } })
        );

        mockEcsUpdateService.mockImplementation(() => Promise.resolve({
            service: {
                deployments: [{
                    id: 'deployment-new-1',
                    status: 'PRIMARY',
                    rolloutState: 'IN_PROGRESS'
                }]
            }
        }));

        mockEcsDescribeServices.mockImplementation(
            () => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deployments: [{
                        id: 'deployment-old-1',
                        status: 'PRIMARY',
                        rolloutState: 'COMPLETED'
                    }]
                }]
            })
        );

        mockCodeDeployCreateDeployment.mockImplementation(
            () => Promise.resolve({ deploymentId: 'deployment-1' })
        );

        mockCodeDeployGetDeploymentGroup.mockImplementation(
            () => Promise.resolve({
                deploymentGroupInfo: {
                    blueGreenDeploymentConfiguration: {
                        deploymentReadyOption: {
                            waitTimeInMinutes: EXPECTED_CODE_DEPLOY_DEPLOYMENT_READY_WAIT_TIME
                        },
                        terminateBlueInstancesOnDeploymentSuccess: {
                            terminationWaitTimeInMinutes: EXPECTED_CODE_DEPLOY_TERMINATION_WAIT_TIME
                        }
                    }
                }
            })
        );

        mockRunTask.mockImplementation(
            () => Promise.resolve({
                failures: [],
                tasks: [
                    {
                        containers: [
                            {
                                lastStatus: "RUNNING",
                                exitCode: 0,
                                reason: '',
                                taskArn: "arn:aws:ecs:fake-region:account_id:task/arn"
                            }
                        ],
                        desiredStatus: "RUNNING",
                        lastStatus: "RUNNING",
                        taskArn: "arn:aws:ecs:fake-region:account_id:task/arn"
                        // taskDefinitionArn: "arn:aws:ecs:<region>:<aws_account_id>:task-definition/amazon-ecs-sample:1"
                    }
                ]
            }));

        mockEcsDescribeTasks.mockImplementation(
            () => Promise.resolve({
                failures: [],
                tasks: [
                    {
                        containers: [
                            {
                                lastStatus: "RUNNING",
                                exitCode: 0,
                                reason: '',
                                taskArn: "arn:aws:ecs:fake-region:account_id:task/arn"
                            }
                        ],
                        desiredStatus: "RUNNING",
                        lastStatus: "RUNNING",
                        taskArn: "arn:aws:ecs:fake-region:account_id:task/arn"
                    }
                ]
            }));

        ECS.mockImplementation(() => mockEcsClient);

        waitUntilTasksStopped.mockImplementation(() => Promise.resolve({}));

        waitUntilServicesStable.mockImplementation(() => Promise.resolve({}));

        CodeDeploy.mockImplementation(() => mockCodeDeployClient);

        waitUntilDeploymentSuccessful.mockImplementation(() => Promise.resolve({}));
    });

    test('registers the task definition contents and updates the service', async () => {
        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);
        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockEcsDescribeServices).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            services: ['service-456']
        });
        expect(mockEcsUpdateService).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            service: 'service-456',
            taskDefinition: 'task:def:arn',
            forceNewDeployment: false,
            enableECSManagedTags: null,
            propagateTags: null,
            volumeConfigurations: []
        });
        expect(waitUntilServicesStable).toHaveBeenCalledTimes(0);
        expect(core.info).toBeCalledWith("Deployment started. Watch this deployment's progress in the Amazon ECS console: https://fake-region.console.aws.amazon.com/ecs/v2/clusters/cluster-789/services/service-456/deployments?region=fake-region");
    });

    test('deploys a pre-registered task definition arn without registering a new revision', async () => {
        core.getInput = jest
            .fn()
            .mockReturnValueOnce('')                     // task-definition
            .mockReturnValueOnce('arn:aws:ecs:fake-region:111122223333:task-definition/task-def-family:7') // task-definition-arn
            .mockReturnValueOnce('service-456')          // service
            .mockReturnValueOnce('cluster-789')          // cluster
            .mockReturnValueOnce('3');                   // max-retries

        await run();

        expect(core.setFailed).toHaveBeenCalledTimes(0);
        expect(mockEcsRegisterTaskDef).toHaveBeenCalledTimes(0);
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'arn:aws:ecs:fake-region:111122223333:task-definition/task-def-family:7');
        expect(mockEcsUpdateService).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            service: 'service-456',
            taskDefinition: 'arn:aws:ecs:fake-region:111122223333:task-definition/task-def-family:7',
            forceNewDeployment: false,
            enableECSManagedTags: null,
            propagateTags: null,
            volumeConfigurations: []
        });
    });

    test('registers the task definition file when both task-definition and task-definition-arn are provided', async () => {
        core.getInput = jest
            .fn()
            .mockReturnValueOnce('task-definition.json') // task-definition
            .mockReturnValueOnce('arn:aws:ecs:fake-region:111122223333:task-definition/task-def-family:7') // task-definition-arn
            .mockReturnValueOnce('service-456')          // service
            .mockReturnValueOnce('cluster-789')          // cluster
            .mockReturnValueOnce('3');                   // max-retries

        await run();

        expect(core.setFailed).toHaveBeenCalledTimes(0);
        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockEcsUpdateService).toHaveBeenNthCalledWith(1, expect.objectContaining({
            taskDefinition: 'task:def:arn'
        }));
    });

    test('fails when neither task-definition nor task-definition-arn is provided', async () => {
        core.getInput = jest
            .fn()
            .mockReturnValueOnce('')                     // task-definition
            .mockReturnValueOnce('')                     // task-definition-arn
            .mockReturnValueOnce('service-456')          // service
            .mockReturnValueOnce('cluster-789')          // cluster
            .mockReturnValueOnce('3');                   // max-retries

        await run();

        expect(core.setFailed).toHaveBeenCalledWith('Either task definition or task definition arn must be provided');
        expect(mockEcsRegisterTaskDef).toHaveBeenCalledTimes(0);
        expect(mockEcsUpdateService).toHaveBeenCalledTimes(0);
    });

    test('creates a CodeDeploy deployment from a pre-registered task definition arn', async () => {
        core.getInput = jest
            .fn()
            .mockReturnValueOnce('')                     // task-definition
            .mockReturnValueOnce('arn:aws:ecs:fake-region:111122223333:task-definition/task-def-family:7') // task-definition-arn
            .mockReturnValueOnce('service-456')          // service
            .mockReturnValueOnce('cluster-789')          // cluster
            .mockReturnValueOnce('3');                   // max-retries

        mockEcsDescribeServices.mockImplementation(
            () => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deploymentController: {
                        type: 'CODE_DEPLOY'
                    }
                }]
            })
        );

        await run();

        expect(core.setFailed).toHaveBeenCalledTimes(0);
        expect(mockEcsRegisterTaskDef).toHaveBeenCalledTimes(0);
        expect(mockCodeDeployCreateDeployment).toHaveBeenNthCalledWith(1, expect.objectContaining({
            revision: expect.objectContaining({
                appSpecContent: expect.objectContaining({
                    content: expect.stringContaining('arn:aws:ecs:fake-region:111122223333:task-definition/task-def-family:7')
                })
            })
        }));
    });

    test('registers the task definition contents and updates the service if deployment controller type is ECS', async () => {
        mockEcsDescribeServices.mockImplementation(
            () => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deploymentController: {
                        type: 'ECS'
                    }
                }]
            })
        );

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);
        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockEcsDescribeServices).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            services: ['service-456']
        });
        expect(mockEcsUpdateService).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            service: 'service-456',
            taskDefinition: 'task:def:arn',
            forceNewDeployment: false,
            enableECSManagedTags: null,
            propagateTags: null,
            volumeConfigurations: []
        });
        expect(waitUntilServicesStable).toHaveBeenCalledTimes(0);
        expect(core.info).toBeCalledWith("Deployment started. Watch this deployment's progress in the Amazon ECS console: https://fake-region.console.aws.amazon.com/ecs/v2/clusters/cluster-789/services/service-456/deployments?region=fake-region");
    });

    test('prints Chinese console domain for cn regions', async () => {
        const originalRegion = config.region;
        config.region = () => Promise.resolve('cn-fake-region');
        await run();

        expect(core.info).toBeCalledWith("Deployment started. Watch this deployment's progress in the Amazon ECS console: https://cn-fake-region.console.amazonaws.cn/ecs/v2/clusters/cluster-789/services/service-456/deployments?region=cn-fake-region");

        // reset
        config.region = originalRegion;
    });

    test('cleans null keys out of the task definition contents', async () => {
        fs.readFileSync.mockImplementation((pathInput, encoding) => {
            if (encoding != 'utf8') {
                throw new Error(`Wrong encoding ${encoding}`);
            }

            return '{ "ipcMode": null, "family": "task-def-family" }';
        });

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);
        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
    });

    test('cleans empty arrays out of the task definition contents', async () => {
        fs.readFileSync.mockImplementation((pathInput, encoding) => {
            if (encoding != 'utf8') {
                throw new Error(`Wrong encoding ${encoding}`);
            }

            return '{ "tags": [], "family": "task-def-family" }';
        });

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);
        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
    });

    test('cleans empty strings and objects out of the task definition contents', async () => {
        fs.readFileSync.mockImplementation((pathInput, encoding) => {
            if (encoding != 'utf8') {
                throw new Error(`Wrong encoding ${encoding}`);
            }

            return `
            {
                "memory": "",
                "containerDefinitions": [ {
                    "name": "sample-container",
                    "logConfiguration": {},
                    "repositoryCredentials": { "credentialsParameter": "" },
                    "command": [
                        ""
                    ],
                    "environment": [
                        {
                            "name": "hello",
                            "value": "world"
                        },
                        {
                            "name": "test",
                            "value": ""
                        },
                        {
                            "name": "",
                            "value": ""
                        }
                    ],
                    "secretOptions": [ {
                        "name": "",
                        "valueFrom": ""
                    } ],
                    "cpu": 0,
                    "essential": false
                } ],
                "requiresCompatibilities": [ "EC2" ],
                "registeredAt": 1611690781,
                "family": "task-def-family"
            }
            `;
        });

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);
        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, {
            family: 'task-def-family',
            containerDefinitions: [
                {
                    name: 'sample-container',
                    cpu: 0,
                    essential: false,
                    environment: [{
                        name: 'hello',
                        value: 'world'
                    }, {
                        "name": "test",
                        "value": ""
                    }]
                }
            ],
            requiresCompatibilities: ['EC2']
        });
    });

    test('preserves empty string values for specified keys when using keep-null-value-keys', async () => {
        core.getInput = jest.fn(input => {
            if (input === 'task-definition') return 'task-definition.json';
            if (input === 'keep-null-value-keys') return '["environment", "tag"]';
            return '';
        });
        
        fs.readFileSync.mockImplementation((pathInput, encoding) => {
            if (encoding != 'utf8') {
                throw new Error(`Wrong encoding ${encoding}`);
            }

            // Create a task definition with properties that we want to preserve
            return JSON.stringify({
                family: 'task-def-family',
                containerDefinitions: [{
                    name: 'sample-container',
                    environment: [{
                        name: 'TEST_ENV',
                        value: ''  // Empty string value that should be preserved
                    }],
                    logConfiguration: {
                        logDriver: 'splunk',
                        options: {
                            'tag': ''  // Empty tag value that should be preserved
                        }
                    },
                    essential: true
                }]
            });
        });

        // Modify the mockEcsRegisterTaskDef to check for preserved empty values
        const originalMockImplementation = mockEcsRegisterTaskDef.getMockImplementation();
        mockEcsRegisterTaskDef.mockImplementation(taskDef => {
            // Check that our empty environment variable value is preserved
            expect(taskDef.containerDefinitions[0].environment[0].value).toBe('');
            
            // Check that our empty tag value is preserved in options
            expect(taskDef.containerDefinitions[0].logConfiguration.options.tag).toBe('');
            
            // Return the original mock implementation response
            return Promise.resolve({ taskDefinition: { taskDefinitionArn: 'task:def:arn' } });
        });

        await run();
        
        // Reset the mock implementation
        mockEcsRegisterTaskDef.mockImplementation(originalMockImplementation);
    });

    test('preserves empty array values for specified keys when using keep-null-value-keys', async () => {
        core.getInput = jest.fn(input => {
            if (input === 'task-definition') return 'task-definition.json';
            if (input === 'keep-null-value-keys') return '["command", "environment"]';
            return '';
        });
        
        fs.readFileSync.mockImplementation((pathInput, encoding) => {
            if (encoding != 'utf8') {
                throw new Error(`Wrong encoding ${encoding}`);
            }

            // Create a task definition with empty array properties that we want to preserve
            return JSON.stringify({
                family: 'task-def-family',
                containerDefinitions: [{
                    name: 'sample-container',
                    command: [],  // Empty array that should be preserved
                    environment: [], // Empty array that should be preserved
                    essential: true
                }]
            });
        });

        // Modify the mockEcsRegisterTaskDef to check for preserved empty arrays
        const originalMockImplementation = mockEcsRegisterTaskDef.getMockImplementation();
        mockEcsRegisterTaskDef.mockImplementation(taskDef => {
            // Check that our empty arrays are preserved
            expect(Array.isArray(taskDef.containerDefinitions[0].command)).toBe(true);
            expect(taskDef.containerDefinitions[0].command.length).toBe(0);
            
            expect(Array.isArray(taskDef.containerDefinitions[0].environment)).toBe(true);
            expect(taskDef.containerDefinitions[0].environment.length).toBe(0);
            
            // Return the original mock implementation response
            return Promise.resolve({ taskDefinition: { taskDefinitionArn: 'task:def:arn' } });
        });

        await run();
        
        // Reset the mock implementation
        mockEcsRegisterTaskDef.mockImplementation(originalMockImplementation);
    });

    test('preserves empty object values for specified keys when using keep-null-value-keys', async () => {
        core.getInput = jest.fn(input => {
            if (input === 'task-definition') return 'task-definition.json';
            if (input === 'keep-null-value-keys') return '["placementConstraints", "volumes"]';
            return '';
        });
        
        fs.readFileSync.mockImplementation((pathInput, encoding) => {
            if (encoding != 'utf8') {
                throw new Error(`Wrong encoding ${encoding}`);
            }

            // Create a task definition with empty object properties that we want to preserve
            return JSON.stringify({
                family: 'task-def-family',
                containerDefinitions: [{
                    name: 'sample-container',
                    essential: true
                }],
                placementConstraints: {}, // Empty object that should be preserved
                volumes: {}  // Empty object that should be preserved
            });
        });

        // Modify the mockEcsRegisterTaskDef to check for preserved empty objects
        const originalMockImplementation = mockEcsRegisterTaskDef.getMockImplementation();
        mockEcsRegisterTaskDef.mockImplementation(taskDef => {
            // Check that our empty objects are preserved
            expect(typeof taskDef.placementConstraints).toBe('object');
            expect(Object.keys(taskDef.placementConstraints).length).toBe(0);
            
            expect(typeof taskDef.volumes).toBe('object');
            expect(Object.keys(taskDef.volumes).length).toBe(0);
            
            // Return the original mock implementation response
            return Promise.resolve({ taskDefinition: { taskDefinitionArn: 'task:def:arn' } });
        });

        await run();
        
        // Reset the mock implementation
        mockEcsRegisterTaskDef.mockImplementation(originalMockImplementation);
    });
    


    test('maintains empty keys in proxyConfiguration.properties for APPMESH', async () => {
        fs.readFileSync.mockImplementation((pathInput, encoding) => {
            if (encoding != 'utf8') {
                throw new Error(`Wrong encoding ${encoding}`);
            }

            return `
            {
                "memory": "",
                "containerDefinitions": [ {
                    "name": "sample-container",
                    "logConfiguration": {},
                    "repositoryCredentials": { "credentialsParameter": "" },
                    "command": [
                        ""
                    ],
                    "environment": [
                        {
                            "name": "hello",
                            "value": "world"
                        },
                        {
                            "name": "",
                            "value": ""
                        }
                    ],
                    "secretOptions": [ {
                        "name": "",
                        "valueFrom": ""
                    } ],
                    "cpu": 0,
                    "essential": false
                } ],
                "requiresCompatibilities": [ "EC2" ],
                "registeredAt": 1611690781,
                "family": "task-def-family",
                "proxyConfiguration": {
                    "type": "APPMESH",
                    "containerName": "envoy",
                    "properties": [
                        {
                            "name": "ProxyIngressPort",
                            "value": "15000"
                        },
                        {
                            "name": "AppPorts",
                            "value": "1234"
                        },
                        {
                            "name": "EgressIgnoredIPs",
                            "value": "169.254.170.2,169.254.169.254"
                        },
                        {
                            "name": "IgnoredGID",
                            "value": ""
                        },
                        {
                            "name": "EgressIgnoredPorts",
                            "value": ""
                        },
                        {
                            "name": "IgnoredUID",
                            "value": "1337"
                        },
                        {
                            "name": "ProxyEgressPort",
                            "value": "15001"
                        },
                        {
                            "value": "some-value"
                        }
                    ]
                }
            }
            `;
        });

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);
        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, {
            family: 'task-def-family',
            containerDefinitions: [
                {
                    name: 'sample-container',
                    cpu: 0,
                    essential: false,
                    environment: [{
                        name: 'hello',
                        value: 'world'
                    }]
                }
            ],
            requiresCompatibilities: ['EC2'],
            proxyConfiguration: {
                type: "APPMESH",
                containerName: "envoy",
                properties: [
                    {
                        name: "ProxyIngressPort",
                        value: "15000"
                    },
                    {
                        name: "AppPorts",
                        value: "1234"
                    },
                    {
                        name: "EgressIgnoredIPs",
                        value: "169.254.170.2,169.254.169.254"
                    },
                    {
                        name: "IgnoredGID",
                        value: ""
                    },
                    {
                        name: "EgressIgnoredPorts",
                        value: ""
                    },
                    {
                        name: "IgnoredUID",
                        value: "1337"
                    },
                    {
                        name: "ProxyEgressPort",
                        value: "15001"
                    },
                    {
                        name: "",
                        value: "some-value"
                    }
                ]
            }
        });
    });

    test('cleans invalid keys out of the task definition contents', async () => {
        fs.readFileSync.mockImplementation((pathInput, encoding) => {
            if (encoding != 'utf8') {
                throw new Error(`Wrong encoding ${encoding}`);
            }

            return '{ "compatibilities": ["EC2"], "taskDefinitionArn": "arn:aws...:task-def-family:1", "family": "task-def-family", "revision": 1, "status": "ACTIVE" }';
        });

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);
        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
    });

    test('registers the task definition contents and creates a CodeDeploy deployment, waits for 30 minutes + deployment group wait time', async () => {
        core.getInput = jest
            .fn()
            .mockReturnValueOnce('task-definition.json') // task-definition
            .mockReturnValueOnce('') // task-definition-arn
            .mockReturnValueOnce('service-456')         // service
            .mockReturnValueOnce('cluster-789')         // cluster
            .mockReturnValueOnce('3')                   // max-retries
            .mockReturnValueOnce('TRUE');               // wait-for-service-stability

        mockEcsDescribeServices.mockImplementation(
            () => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deploymentController: {
                        type: 'CODE_DEPLOY'
                    }
                }]
            })
        );

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockEcsDescribeServices).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            services: ['service-456']
        });

        expect(mockCodeDeployCreateDeployment).toHaveBeenNthCalledWith(1, {
            applicationName: 'AppECS-cluster-789-service-456',
            deploymentGroupName: 'DgpECS-cluster-789-service-456',
            revision: {
                revisionType: 'AppSpecContent',
                appSpecContent: {
                    content: JSON.stringify({
                        Resources: [{
                            TargetService: {
                                Type: 'AWS::ECS::Service',
                                Properties: {
                                    TaskDefinition: 'task:def:arn',
                                    LoadBalancerInfo: {
                                        ContainerName: "web",
                                        ContainerPort: 80
                                    }
                                }
                            }
                        }]
                    }),
                    sha256: '0911d1e99f48b492e238d1284d8ddb805382d33e1d1fc74ffadf37d8b7e6d096'
                }
            }
        });

        expect(waitUntilDeploymentSuccessful).toHaveBeenNthCalledWith(
            1,
            {
                client: mockCodeDeployClient,
                minDelay: 15,
                maxDelay: 120,
                maxWaitTime: (
                    EXPECTED_DEFAULT_WAIT_TIME +
                    EXPECTED_CODE_DEPLOY_TERMINATION_WAIT_TIME +
                    EXPECTED_CODE_DEPLOY_DEPLOYMENT_READY_WAIT_TIME
                ) * 60,
            },
            {
                deploymentId: 'deployment-1',
            }
        );

        expect(mockEcsUpdateService).toHaveBeenCalledTimes(0);
        expect(waitUntilServicesStable).toHaveBeenCalledTimes(0);

        expect(core.info).toBeCalledWith("Deployment started. Watch this deployment's progress in the AWS CodeDeploy console: https://console.aws.amazon.com/codesuite/codedeploy/deployments/deployment-1?region=fake-region");
    });

    test('registers the task definition contents and creates a CodeDeploy deployment, waits for 1 hour + deployment group\'s wait time', async () => {
        core.getInput = jest
            .fn()
            .mockReturnValueOnce('task-definition.json') // task-definition
            .mockReturnValueOnce('') // task-definition-arn
            .mockReturnValueOnce('service-456')         // service
            .mockReturnValueOnce('cluster-789')         // cluster
            .mockReturnValueOnce('3')                   // max-retries
            .mockReturnValueOnce('TRUE')                // wait-for-service-stability
            .mockReturnValueOnce('60');                 // wait-for-minutes

        mockEcsDescribeServices.mockImplementation(
            () => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deploymentController: {
                        type: 'CODE_DEPLOY'
                    }
                }]
            })
        );

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockEcsDescribeServices).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            services: ['service-456']
        });

        expect(mockCodeDeployCreateDeployment).toHaveBeenNthCalledWith(1, {
            applicationName: 'AppECS-cluster-789-service-456',
            deploymentGroupName: 'DgpECS-cluster-789-service-456',
            revision: {
                revisionType: 'AppSpecContent',
                appSpecContent: {
                    content: JSON.stringify({
                        Resources: [{
                            TargetService: {
                                Type: 'AWS::ECS::Service',
                                Properties: {
                                    TaskDefinition: 'task:def:arn',
                                    LoadBalancerInfo: {
                                        ContainerName: "web",
                                        ContainerPort: 80
                                    }
                                }
                            }
                        }]
                    }),
                    sha256: '0911d1e99f48b492e238d1284d8ddb805382d33e1d1fc74ffadf37d8b7e6d096'
                }
            }
        });

        expect(waitUntilDeploymentSuccessful).toHaveBeenNthCalledWith(
            1,
            {
                client: mockCodeDeployClient,
                minDelay: 15,
                maxDelay: 120,
                maxWaitTime: (
                    60 +
                    EXPECTED_CODE_DEPLOY_TERMINATION_WAIT_TIME +
                    EXPECTED_CODE_DEPLOY_DEPLOYMENT_READY_WAIT_TIME
                ) * 60,
            },
            {
                deploymentId: 'deployment-1',
            }
        );

        expect(mockEcsUpdateService).toHaveBeenCalledTimes(0);
        expect(waitUntilServicesStable).toHaveBeenCalledTimes(0);
    });

    test('registers the task definition contents and creates a CodeDeploy deployment, waits for max 6 hours', async () => {
        core.getInput = jest
            .fn()
            .mockReturnValueOnce('task-definition.json') // task-definition
            .mockReturnValueOnce('') // task-definition-arn
            .mockReturnValueOnce('service-456')         // service
            .mockReturnValueOnce('cluster-789')         // cluster
            .mockReturnValueOnce('3')                   // max-retries
            .mockReturnValueOnce('TRUE')                // wait-for-service-stability
            .mockReturnValueOnce('1000');               // wait-for-minutes

        mockEcsDescribeServices.mockImplementation(
            () => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deploymentController: {
                        type: 'CODE_DEPLOY'
                    }
                }]
            })
        );

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockEcsDescribeServices).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            services: ['service-456']
        });

        expect(mockCodeDeployCreateDeployment).toHaveBeenNthCalledWith(1, {
            applicationName: 'AppECS-cluster-789-service-456',
            deploymentGroupName: 'DgpECS-cluster-789-service-456',
            revision: {
                revisionType: 'AppSpecContent',
                appSpecContent: {
                    content: JSON.stringify({
                        Resources: [{
                            TargetService: {
                                Type: 'AWS::ECS::Service',
                                Properties: {
                                    TaskDefinition: 'task:def:arn',
                                    LoadBalancerInfo: {
                                        ContainerName: "web",
                                        ContainerPort: 80
                                    }
                                }
                            }
                        }]
                    }),
                    sha256: '0911d1e99f48b492e238d1284d8ddb805382d33e1d1fc74ffadf37d8b7e6d096'
                }
            }
        });

        expect(waitUntilDeploymentSuccessful).toHaveBeenNthCalledWith(
            1,
            {
                client: mockCodeDeployClient,
                minDelay: 15,
                maxDelay: 120,
                maxWaitTime: 6 * 60 * 60,
            },
            {
                deploymentId: 'deployment-1',
            }
        );

        expect(mockEcsUpdateService).toHaveBeenCalledTimes(0);
        expect(waitUntilServicesStable).toHaveBeenCalledTimes(0);
    });

    test('does not wait for a CodeDeploy deployment, parses JSON appspec file', async () => {
        core.getInput = jest
            .fn(input => {
                if (input === 'task-definition') return 'task-definition.json';
                if (input === 'service') return 'service-456';
                if (input === 'cluster') return 'cluster-789';
                if (input === 'wait-for-service-stability') return 'false';
                if (input === 'codedeploy-appspec') return '/hello/appspec.json';
                if (input === 'codedeploy-application') return 'MyApplication';
                if (input === 'codedeploy-deployment-group') return 'MyDeploymentGroup';
                return '';
            });

        fs.readFileSync.mockReturnValue(`
            {
                "Resources": [
                    {
                        "TargetService": {
                            "Type": "AWS::ECS::Service",
                            "Properties": {
                                "TaskDefinition": "helloworld",
                                "LoadBalancerInfo": {
                                    "ContainerName": "web",
                                    "ContainerPort": 80
                                }
                            }
                        }
                    }
                ]
            }
        `);

        fs.readFileSync.mockImplementation((pathInput, encoding) => {
            if (encoding != 'utf8') {
                throw new Error(`Wrong encoding ${encoding}`);
            }

            if (pathInput == path.join('/hello/appspec.json')) {
                return `
                {
                    "Resources": [
                        {
                            "TargetService": {
                                "Type": "AWS::ECS::Service",
                                "Properties": {
                                    "TaskDefinition": "helloworld",
                                    "LoadBalancerInfo": {
                                        "ContainerName": "web",
                                        "ContainerPort": 80
                                    }
                                }
                            }
                        }
                    ]
                }`;
            }

            if (pathInput == path.join(process.env.GITHUB_WORKSPACE, 'task-definition.json')) {
                return JSON.stringify({ family: 'task-def-family' });
            }

            throw new Error(`Unknown path ${pathInput}`);
        });

        mockEcsDescribeServices.mockImplementation(
            () => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deploymentController: {
                        type: 'CODE_DEPLOY'
                    }
                }]
            })
        );

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockEcsDescribeServices).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            services: ['service-456']
        });

        expect(mockCodeDeployCreateDeployment).toHaveBeenNthCalledWith(1, {
            applicationName: 'MyApplication',
            deploymentGroupName: 'MyDeploymentGroup',
            revision: {
                revisionType: 'AppSpecContent',
                appSpecContent: {
                    content: JSON.stringify({
                        Resources: [{
                            TargetService: {
                                Type: 'AWS::ECS::Service',
                                Properties: {
                                    TaskDefinition: 'task:def:arn',
                                    LoadBalancerInfo: {
                                        ContainerName: "web",
                                        ContainerPort: 80
                                    }
                                }
                            }
                        }]
                    }),
                    sha256: '0911d1e99f48b492e238d1284d8ddb805382d33e1d1fc74ffadf37d8b7e6d096'
                }
            }
        });

        expect(waitUntilDeploymentSuccessful).toHaveBeenCalledTimes(0);
        expect(mockEcsUpdateService).toHaveBeenCalledTimes(0);
        expect(waitUntilServicesStable).toHaveBeenCalledTimes(0);
    });

    test('registers the task definition contents and creates a CodeDeploy deployment with custom application, deployment group, description and config', async () => {
        core.getInput = jest
            .fn(input => {
                return {
                    'task-definition': 'task-definition.json',
                    'service': 'service-456',
                    'cluster': 'cluster-789',
                    'wait-for-service-stability': 'TRUE',
                    'codedeploy-application': 'Custom-Application',
                    'codedeploy-deployment-group': 'Custom-Deployment-Group',
                    'codedeploy-deployment-description': 'Custom-Deployment',
                    'codedeploy-deployment-config': 'CodeDeployDefault.AllAtOnce'
                }[input];
            });

        mockEcsDescribeServices.mockImplementation(
            () => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deploymentController: {
                        type: 'CODE_DEPLOY'
                    }
                }]
            })
        );

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockEcsDescribeServices).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            services: ['service-456']
        });

        expect(mockCodeDeployCreateDeployment).toHaveBeenNthCalledWith(1, {
            applicationName: 'Custom-Application',
            deploymentGroupName: 'Custom-Deployment-Group',
            deploymentConfigName: 'CodeDeployDefault.AllAtOnce',
            description: 'Custom-Deployment',
            revision: {
                revisionType: 'AppSpecContent',
                appSpecContent: {
                    content: JSON.stringify({
                        Resources: [{
                            TargetService: {
                                Type: 'AWS::ECS::Service',
                                Properties: {
                                    TaskDefinition: 'task:def:arn',
                                    LoadBalancerInfo: {
                                        ContainerName: "web",
                                        ContainerPort: 80
                                    }
                                }
                            }
                        }]
                    }),
                    sha256: '0911d1e99f48b492e238d1284d8ddb805382d33e1d1fc74ffadf37d8b7e6d096'
                }
            }
        });

        expect(waitUntilDeploymentSuccessful).toHaveBeenNthCalledWith(
            1,
            {
                client: mockCodeDeployClient,
                minDelay: 15,
                maxDelay: 120,
                maxWaitTime: (
                    EXPECTED_DEFAULT_WAIT_TIME +
                    EXPECTED_CODE_DEPLOY_TERMINATION_WAIT_TIME +
                    EXPECTED_CODE_DEPLOY_DEPLOYMENT_READY_WAIT_TIME
                ) * 60,
            },
            {
                deploymentId: 'deployment-1',
            }
        );

        expect(mockEcsUpdateService).toHaveBeenCalledTimes(0);
        expect(waitUntilServicesStable).toHaveBeenCalledTimes(0);

        expect(core.info).toBeCalledWith("Deployment started. Watch this deployment's progress in the AWS CodeDeploy console: https://console.aws.amazon.com/codesuite/codedeploy/deployments/deployment-1?region=fake-region");
    });

    test('creates CodeDeploy deployment with custom max delay', async () => {
        core.getInput = jest.fn(input => {
            if (input === 'task-definition') return 'task-definition.json';
            if (input === 'service') return 'service-456';
            if (input === 'cluster') return 'cluster-789';
            if (input === 'wait-for-service-stability') return 'TRUE';
            if (input === 'wait-max-delay-seconds') return '15';
            return '';
        });

        mockEcsDescribeServices.mockImplementation(
            () => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deploymentController: {
                        type: 'CODE_DEPLOY'
                    }
                }]
            })
        );

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(waitUntilDeploymentSuccessful).toHaveBeenNthCalledWith(
            1,
            {
                client: mockCodeDeployClient,
                minDelay: 15,
                maxDelay: 15,
                maxWaitTime: (
                    EXPECTED_DEFAULT_WAIT_TIME +
                    EXPECTED_CODE_DEPLOY_TERMINATION_WAIT_TIME +
                    EXPECTED_CODE_DEPLOY_DEPLOYMENT_READY_WAIT_TIME
                ) * 60,
            },
            {
                deploymentId: 'deployment-1',
            }
        );
    });

    test('registers the task definition contents at an absolute path', async () => {
        core.getInput = jest.fn().mockReturnValueOnce('/hello/task-definition.json').mockReturnValueOnce('');
        fs.readFileSync.mockImplementation((pathInput, encoding) => {
            if (encoding != 'utf8') {
                throw new Error(`Wrong encoding ${encoding}`);
            }

            if (pathInput == '/hello/task-definition.json') {
                return JSON.stringify({ family: 'task-def-family-absolute-path' });
            }

            throw new Error(`Unknown path ${pathInput}`);
        });

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family-absolute-path' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
    });

    test('waits for the service to be stable', async () => {
        core.getInput = jest
            .fn()
            .mockReturnValueOnce('task-definition.json') // task-definition
            .mockReturnValueOnce('') // task-definition-arn
            .mockReturnValueOnce('service-456')          // service
            .mockReturnValueOnce('cluster-789')          // cluster
            .mockReturnValueOnce('3')                    // max-retries
            .mockReturnValueOnce('TRUE')                 // wait-for-service-stability
            .mockReturnValueOnce('');                    // desired count

        mockEcsDescribeServices
            .mockImplementationOnce(() => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deployments: [{ id: 'deployment-old-1', status: 'PRIMARY', rolloutState: 'COMPLETED' }]
                }]
            }))
            .mockImplementationOnce(() => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deployments: [{ id: 'deployment-new-1', status: 'PRIMARY', rolloutState: 'COMPLETED' }]
                }]
            }));

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(mockEcsDescribeServices).toHaveBeenCalledTimes(2);
        expect(waitUntilServicesStable).toHaveBeenNthCalledWith(
            1,
            {
                client: mockEcsClient,
                minDelay: 15,
                maxDelay: 120,
                maxWaitTime: EXPECTED_DEFAULT_WAIT_TIME * 60,
            },
            {
                services: ['service-456'],
                cluster: 'cluster-789',
            }
        );
    });

    test('waits for the service to be stable for specified minutes', async () => {
        core.getInput = jest
            .fn()
            .mockReturnValueOnce('task-definition.json') // task-definition
            .mockReturnValueOnce('') // task-definition-arn
            .mockReturnValueOnce('service-456')          // service
            .mockReturnValueOnce('cluster-789')          // cluster
            .mockReturnValueOnce('3')                    // max-retries
            .mockReturnValueOnce('TRUE')                 // wait-for-service-stability
            .mockReturnValueOnce('60')                   // wait-for-minutes
            .mockReturnValueOnce('');                    // desired count

        mockEcsDescribeServices
            .mockImplementationOnce(() => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deployments: [{ id: 'deployment-old-1', status: 'PRIMARY', rolloutState: 'COMPLETED' }]
                }]
            }))
            .mockImplementationOnce(() => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deployments: [{ id: 'deployment-new-1', status: 'PRIMARY', rolloutState: 'COMPLETED' }]
                }]
            }));

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockEcsDescribeServices).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            services: ['service-456']
        });
        expect(mockEcsUpdateService).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            service: 'service-456',
            taskDefinition: 'task:def:arn',
            forceNewDeployment: false,
            enableECSManagedTags: null,
            propagateTags: null,
            volumeConfigurations: []
        });
        expect(waitUntilServicesStable).toHaveBeenNthCalledWith(
            1,
            {
                client: mockEcsClient,
                minDelay: 15,
                maxDelay: 120,
                maxWaitTime: 60 * 60,
            },
            {
                services: ['service-456'],
                cluster: 'cluster-789',
            }
        );
    });

    test('waits for the service to be stable for max 6 hours', async () => {
        core.getInput = jest
            .fn()
            .mockReturnValueOnce('task-definition.json') // task-definition
            .mockReturnValueOnce('') // task-definition-arn
            .mockReturnValueOnce('service-456')          // service
            .mockReturnValueOnce('cluster-789')          // cluster
            .mockReturnValueOnce('3')                    // max-retries
            .mockReturnValueOnce('TRUE')                 // wait-for-service-stability
            .mockReturnValueOnce('1000')                 // wait-for-minutes
            .mockReturnValueOnce('abc');                 // desired count is NaN

        mockEcsDescribeServices
            .mockImplementationOnce(() => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deployments: [{ id: 'deployment-old-1', status: 'PRIMARY', rolloutState: 'COMPLETED' }]
                }]
            }))
            .mockImplementationOnce(() => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deployments: [{ id: 'deployment-new-1', status: 'PRIMARY', rolloutState: 'COMPLETED' }]
                }]
            }));

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockEcsDescribeServices).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            services: ['service-456']
        });
        expect(mockEcsUpdateService).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            service: 'service-456',
            taskDefinition: 'task:def:arn',
            forceNewDeployment: false,
            enableECSManagedTags: null,
            propagateTags: null,
            volumeConfigurations: []
        });
        expect(waitUntilServicesStable).toHaveBeenNthCalledWith(
            1,
            {
                client: mockEcsClient,
                minDelay: 15,
                maxDelay: 120,
                maxWaitTime: 6 * 60 * 60,
            },
            {
                services: ['service-456'],
                cluster: 'cluster-789',
            }
        );
    });

    test('waits for the service to be stable with custom max delay', async () => {
        core.getInput = jest.fn(input => {
            if (input === 'task-definition') return 'task-definition.json';
            if (input === 'service') return 'service-456';
            if (input === 'cluster') return 'cluster-789';
            if (input === 'wait-for-service-stability') return 'TRUE';
            if (input === 'wait-max-delay-seconds') return '15';
            return '';
        });

        mockEcsDescribeServices
            .mockImplementationOnce(() => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deployments: [{ id: 'deployment-old-1', status: 'PRIMARY', rolloutState: 'COMPLETED' }]
                }]
            }))
            .mockImplementationOnce(() => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deployments: [{ id: 'deployment-new-1', status: 'PRIMARY', rolloutState: 'COMPLETED' }]
                }]
            }));

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(waitUntilServicesStable).toHaveBeenNthCalledWith(
            1,
            {
                client: mockEcsClient,
                minDelay: 15,
                maxDelay: 15,
                maxWaitTime: EXPECTED_DEFAULT_WAIT_TIME * 60,
            },
            {
                services: ['service-456'],
                cluster: 'cluster-789',
            }
        );
    });

    test('force new deployment', async () => {
        core.getInput = jest.fn(input => {
            if (input === 'task-definition') return 'task-definition.json';
            if (input === 'service') return 'service-456';
            if (input === 'cluster') return 'cluster-789';
            if (input === 'force-new-deployment') return 'true';
            if (input === 'desired-count') return '4';
            return '';
        });

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockEcsDescribeServices).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            services: ['service-456']
        });
        expect(mockEcsUpdateService).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            desiredCount: 4,
            service: 'service-456',
            taskDefinition: 'task:def:arn',
            forceNewDeployment: true,
            enableECSManagedTags: null,
            propagateTags: null,
            volumeConfigurations: []
        });
    });

    test('defaults to the default cluster', async () => {
        core.getInput = jest
            .fn()
            .mockReturnValueOnce('task-definition.json') // task-definition
            .mockReturnValueOnce('') // task-definition-arn
            .mockReturnValueOnce('service-456')          // service
            .mockReturnValueOnce('');                    // desired count

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockEcsDescribeServices).toHaveBeenNthCalledWith(1, {
            cluster: 'default',
            services: ['service-456']
        });
        expect(mockEcsUpdateService).toHaveBeenNthCalledWith(1, {
            cluster: 'default',
            service: 'service-456',
            taskDefinition: 'task:def:arn',
            forceNewDeployment: false,
            enableECSManagedTags: null,
            propagateTags: null,
            volumeConfigurations: []
        });
    });

    test('does not update service if none specified', async () => {
        core.getInput = jest
            .fn()
            .mockReturnValueOnce('task-definition.json') // task-definition
            .mockReturnValueOnce(''); // task-definition-arn

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockEcsDescribeServices).toHaveBeenCalledTimes(0);
        expect(mockEcsUpdateService).toHaveBeenCalledTimes(0);
    });

    test('run task', async () => {
        core.getInput = jest
            .fn(input => {
                if (input === 'task-definition') return 'task-definition.json';
                if (input === 'run-task') return 'true';
                if (input === 'run-task-launch-type') return 'FARGATE';
                if (input === 'run-task-container-overrides') return '[]';
                if (input === 'run-task-tags') return '[]';
                if (input === 'run-task-capacity-provider-strategy') return '[]';
                if (input === 'run-task-managed-ebs-volume-name') return '';
                if (input === 'run-task-managed-ebs-volume') return '{}';
                return '';
            });

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockRunTask).toHaveBeenCalledTimes(1);
        expect(mockRunTask).toHaveBeenNthCalledWith(1,{
            startedBy: 'GitHub-Actions',
            cluster: 'default',
            capacityProviderStrategy: null,
            launchType: 'FARGATE',
            taskDefinition: 'task:def:arn',
            overrides: {"containerOverrides": []},
            networkConfiguration: null,
            enableECSManagedTags: null,
            tags: [],
            volumeConfigurations: []
        });

        expect(core.setOutput).toHaveBeenNthCalledWith(2, 'run-task-arn', ["arn:aws:ecs:fake-region:account_id:task/arn"]);
    });

    test('run task with options', async () => {
        core.getInput = jest
            .fn(input => {
                if (input === 'task-definition') return 'task-definition.json';
                if (input === 'cluster') return 'somecluster';
                if (input === 'enable-ecs-managed-tags') return 'false';
                if (input === 'run-task') return 'true';
                if (input === 'wait-for-task-stopped') return 'false';
                if (input === 'run-task-started-by') return 'someJoe';
                if (input === 'run-task-launch-type') return 'EC2';
                if (input === 'run-task-subnets') return 'a,b';
                if (input === 'run-task-security-groups') return 'c,d';
                if (input === 'run-task-container-overrides') return JSON.stringify([{ name: 'someapp', command: 'somecmd' }]);
                if (input === 'run-task-assign-public-IP') return 'DISABLED';
                if (input === 'run-task-tags') return '[{"key": "project", "value": "myproject"}]';
                if (input === 'run-task-capacity-provider-strategy') return '[]';
                if (input === 'run-task-managed-ebs-volume-name') return '';
                if (input === 'run-task-managed-ebs-volume') return '{}';
                return '';
            });

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockRunTask).toHaveBeenCalledWith({
            startedBy: 'someJoe',
            cluster: 'somecluster',
            capacityProviderStrategy: null,
            launchType: 'EC2',
            taskDefinition: 'task:def:arn',
            overrides: { containerOverrides: [{ name: 'someapp', command: 'somecmd' }] },
            networkConfiguration: { awsvpcConfiguration: { subnets: ['a', 'b'], securityGroups: ['c', 'd'], assignPublicIp: "DISABLED" } },
            enableECSManagedTags: false,
            tags: [{"key": "project", "value": "myproject"}],
            volumeConfigurations: []
        });
        expect(core.setOutput).toHaveBeenNthCalledWith(2, 'run-task-arn', ["arn:aws:ecs:fake-region:account_id:task/arn"]);
    });

    test('run task with capacity provider strategy', async () => {
        core.getInput = jest
            .fn(input => {
                if (input === 'task-definition') return 'task-definition.json';
                if (input === 'cluster') return 'somecluster';
                if (input === 'enable-ecs-managed-tags') return 'false';
                if (input === 'run-task') return 'true';
                if (input === 'wait-for-task-stopped') return 'false';
                if (input === 'run-task-started-by') return 'someJoe';
                if (input === 'run-task-launch-type') return '';
                if (input === 'run-task-subnets') return 'a,b';
                if (input === 'run-task-security-groups') return 'c,d';
                if (input === 'run-task-container-overrides') return JSON.stringify([{ name: 'someapp', command: 'somecmd' }]);
                if (input === 'run-task-assign-public-IP') return 'DISABLED';
                if (input === 'run-task-tags') return '[{"key": "project", "value": "myproject"}]';
                if (input === 'run-task-capacity-provider-strategy') return '[{"capacityProvider":"FARGATE_SPOT","weight":1}]';
                if (input === 'run-task-managed-ebs-volume-name') return '';
                if (input === 'run-task-managed-ebs-volume') return '{}';
                return '';
            });

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockRunTask).toHaveBeenCalledWith({
            startedBy: 'someJoe',
            cluster: 'somecluster',
            capacityProviderStrategy: [{"capacityProvider":"FARGATE_SPOT","weight":1}],
            launchType: null,
            taskDefinition: 'task:def:arn',
            overrides: { containerOverrides: [{ name: 'someapp', command: 'somecmd' }] },
            networkConfiguration: { awsvpcConfiguration: { subnets: ['a', 'b'], securityGroups: ['c', 'd'], assignPublicIp: "DISABLED" } },
            enableECSManagedTags: false,
            tags: [{"key": "project", "value": "myproject"}],
            volumeConfigurations: []
        });
        expect(core.setOutput).toHaveBeenNthCalledWith(2, 'run-task-arn', ["arn:aws:ecs:fake-region:account_id:task/arn"]);
    });

    test('run task and service ', async () => {
        core.getInput = jest.fn(input => {
            if (input === 'task-definition') return 'task-definition.json';
            if (input === 'service') return 'service-456';
            if (input === 'cluster') return 'somecluster';
            if (input === 'wait-for-service-stability') return 'true';
            if (input === 'run-task') return 'true';
            if (input === 'wait-for-task-stopped') return 'false';
            if (input === 'run-task-started-by') return 'someJoe';
            if (input === 'run-task-launch-type') return 'EC2';
            if (input === 'run-task-subnets') return 'a,b';
            if (input === 'run-task-security-groups') return 'c,d';
            if (input === 'run-task-assign-public-IP') return 'DISABLED';
            if (input === 'run-task-container-overrides') return JSON.stringify([{ name: 'someapp', command: 'somecmd' }]);
            // Empty string for all other inputs
            return '';
        });

        mockEcsDescribeServices
            .mockImplementationOnce(() => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deployments: [{ id: 'deployment-old-1', status: 'PRIMARY', rolloutState: 'COMPLETED' }]
                }]
            }))
            .mockImplementationOnce(() => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deployments: [{ id: 'deployment-new-1', status: 'PRIMARY', rolloutState: 'COMPLETED' }]
                }]
            }));

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockEcsDescribeServices).toHaveBeenNthCalledWith(1, {
            cluster: 'somecluster',
            services: ['service-456']
        });
        expect(mockEcsUpdateService).toHaveBeenNthCalledWith(1, {
            cluster: 'somecluster',
            service: 'service-456',
            taskDefinition: 'task:def:arn',
            forceNewDeployment: false,
            enableECSManagedTags: null,
            propagateTags: null,
            volumeConfigurations: []
        });
        expect(mockRunTask).toHaveBeenCalledWith({
            startedBy: 'someJoe',
            cluster: 'somecluster',
            taskDefinition: 'task:def:arn',
            capacityProviderStrategy: null,
            launchType: 'EC2',
            overrides: { containerOverrides: [{ name: 'someapp', command: 'somecmd' }] },
            networkConfiguration: { awsvpcConfiguration: { subnets: ['a', 'b'], securityGroups: ['c', 'd'], assignPublicIp: "DISABLED" } },
            enableECSManagedTags: null,
            tags: [],
            volumeConfigurations: []
        });
        expect(core.setOutput).toHaveBeenNthCalledWith(2, 'run-task-arn', ["arn:aws:ecs:fake-region:account_id:task/arn"]);
    });

    test('run task and wait for it to stop', async () => {
        core.getInput = jest
            .fn(input => {
                if (input === 'task-definition') return 'task-definition.json';
                if (input === 'cluster') return 'somecluster';
                if (input === 'run-task') return 'true';
                if (input === 'wait-for-task-stopped') return 'true';
                if (input === 'run-task-launch-type') return 'FARGATE';
                if (input === 'run-task-container-overrides') return '[]';
                if (input === 'run-task-tags') return '[]';
                if (input === 'run-task-capacity-provider-strategy') return '[]';
                if (input === 'run-task-managed-ebs-volume-name') return '';
                if (input === 'run-task-managed-ebs-volume') return '{}';
                return '';
            });

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockRunTask).toHaveBeenCalledTimes(1);
        expect(core.setOutput).toHaveBeenNthCalledWith(2, 'run-task-arn', ["arn:aws:ecs:fake-region:account_id:task/arn"]);
        expect(waitUntilTasksStopped).toHaveBeenCalledTimes(1);
    });

    test('run task and wait for it to stop with default max delay of 120 seconds', async () => {
        core.getInput = jest
            .fn(input => {
                if (input === 'task-definition') return 'task-definition.json';
                if (input === 'cluster') return 'somecluster';
                if (input === 'run-task') return 'true';
                if (input === 'wait-for-task-stopped') return 'true';
                if (input === 'run-task-launch-type') return 'FARGATE';
                if (input === 'run-task-container-overrides') return '[]';
                if (input === 'run-task-tags') return '[]';
                if (input === 'run-task-capacity-provider-strategy') return '[]';
                if (input === 'run-task-managed-ebs-volume-name') return '';
                if (input === 'run-task-managed-ebs-volume') return '{}';
                return '';
            });

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(waitUntilTasksStopped).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({ minDelay: 15, maxDelay: 120 }),
            expect.anything()
        );
    });

    test('run task and wait for it to stop with custom max delay', async () => {
        core.getInput = jest
            .fn(input => {
                if (input === 'task-definition') return 'task-definition.json';
                if (input === 'cluster') return 'somecluster';
                if (input === 'run-task') return 'true';
                if (input === 'wait-for-task-stopped') return 'true';
                if (input === 'wait-max-delay-seconds') return '15';
                if (input === 'run-task-launch-type') return 'FARGATE';
                if (input === 'run-task-container-overrides') return '[]';
                if (input === 'run-task-tags') return '[]';
                if (input === 'run-task-capacity-provider-strategy') return '[]';
                if (input === 'run-task-managed-ebs-volume-name') return '';
                if (input === 'run-task-managed-ebs-volume') return '{}';
                return '';
            });

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(waitUntilTasksStopped).toHaveBeenNthCalledWith(
            1,
            {
                client: mockEcsClient,
                minDelay: 15,
                maxDelay: 15,
                maxWaitTime: EXPECTED_DEFAULT_WAIT_TIME * 60,
            },
            {
                cluster: 'somecluster',
                tasks: ["arn:aws:ecs:fake-region:account_id:task/arn"],
            }
        );
    });

    test('run task in bridge network mode', async () => {
        core.getInput = jest
            .fn(input => {
                if (input === 'task-definition') return 'task-definition.json';
                if (input === 'service') return 'service-456';
                if (input === 'cluster') return 'somecluster';
                if (input === 'wait-for-service-stability') return 'true';
                if (input === 'run-task') return 'true';
                if (input === 'wait-for-task-stopped') return 'true';
                if (input === 'run-task-started-by') return 'someJoe';
                if (input === 'run-task-launch-type') return 'EC2';
                if (input === 'run-task-container-overrides') return '[]';
                if (input === 'run-task-tags') return '[]';
                if (input === 'run-task-capacity-provider-strategy') return '[]';
                if (input === 'run-task-managed-ebs-volume-name') return '';
                if (input === 'run-task-managed-ebs-volume') return '{}';
                return '';
            });

        mockEcsDescribeServices
            .mockImplementationOnce(() => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deployments: [{ id: 'deployment-old-1', status: 'PRIMARY', rolloutState: 'COMPLETED' }]
                }]
            }))
            .mockImplementationOnce(() => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deployments: [{ id: 'deployment-new-1', status: 'PRIMARY', rolloutState: 'COMPLETED' }]
                }]
            }));

        await run();
        expect(mockRunTask).toHaveBeenCalledWith({
            startedBy: 'someJoe',
            cluster: 'somecluster',
            taskDefinition: 'task:def:arn',
            capacityProviderStrategy: null,
            launchType: 'EC2',
            overrides: { containerOverrides: [] },
            networkConfiguration: null,
            enableECSManagedTags: null,
            tags: [],
            volumeConfigurations: []
        });
    });

    test('run task with setting true to enableECSManagedTags', async () => {
        core.getInput = jest
            .fn(input => {
                if (input === 'task-definition') return 'task-definition.json';
                if (input === 'cluster') return 'somecluster';
                if (input === 'enable-ecs-managed-tags') return 'true';
                if (input === 'run-task') return 'true';
                if (input === 'run-task-launch-type') return 'FARGATE';
                if (input === 'run-task-container-overrides') return '[]';
                if (input === 'run-task-tags') return '[]';
                if (input === 'run-task-capacity-provider-strategy') return '[]';
                if (input === 'run-task-managed-ebs-volume-name') return '';
                if (input === 'run-task-managed-ebs-volume') return '{}';
                return '';
            });

        await run();
        expect(mockRunTask).toHaveBeenCalledWith({
            startedBy: 'GitHub-Actions',
            cluster: 'somecluster',
            taskDefinition: 'task:def:arn',
            capacityProviderStrategy: null,
            launchType: 'FARGATE',
            overrides: { containerOverrides: [] },
            networkConfiguration: null,
            enableECSManagedTags: true,
            tags: [],
            volumeConfigurations: []
        });
    });

    test('run task with setting false to enableECSManagedTags', async () => {
        core.getInput = jest
            .fn(input => {
                if (input === 'task-definition') return 'task-definition.json';
                if (input === 'cluster') return 'somecluster';
                if (input === 'enable-ecs-managed-tags') return 'false';
                if (input === 'run-task') return 'true';
                if (input === 'run-task-launch-type') return 'FARGATE';
                if (input === 'run-task-container-overrides') return '[]';
                if (input === 'run-task-tags') return '[]';
                if (input === 'run-task-capacity-provider-strategy') return '[]';
                if (input === 'run-task-managed-ebs-volume-name') return '';
                if (input === 'run-task-managed-ebs-volume') return '{}';
                return '';
            });

        await run();
        expect(mockRunTask).toHaveBeenCalledWith({
            startedBy: 'GitHub-Actions',
            cluster: 'somecluster',
            taskDefinition: 'task:def:arn',
            capacityProviderStrategy: null,
            launchType: 'FARGATE',
            overrides: { containerOverrides: [] },
            networkConfiguration: null,
            enableECSManagedTags: false,
            tags: [],
            volumeConfigurations: []
        });
    });

    test('error is caught if run task fails with (wait-for-task-stopped: true)', async () => {
        core.getInput = jest.fn(input => {
            if (input === 'task-definition') return 'task-definition.json';
            if (input === 'cluster') return 'somecluster';
            if (input === 'run-task') return 'true';
            if (input === 'wait-for-task-stopped') return 'true';
            if (input === 'run-task-launch-type') return 'FARGATE';
            if (input === 'run-task-container-overrides') return '[]';
            if (input === 'run-task-tags') return '[]';
            if (input === 'run-task-capacity-provider-strategy') return '[]';
            if (input === 'run-task-managed-ebs-volume-name') return '';
            if (input === 'run-task-managed-ebs-volume') return '{}';
            return '';
        });

        mockRunTask.mockImplementation(
            () => Promise.resolve({
                failures: [{
                    reason: 'TASK_FAILED',
                    arn: "arn:aws:ecs:fake-region:account_id:task/arn"
                }],
                tasks: [
                    {
                        containers: [
                            {
                                lastStatus: "RUNNING",
                                exitCode: 0,
                                reason: '',
                                taskArn: "arn:aws:ecs:fake-region:account_id:task/arn"
                            }
                        ],
                        desiredStatus: "RUNNING",
                        lastStatus: "STOPPED",
                        taskArn: "arn:aws:ecs:fake-region:account_id:task/arn"
                    }
                ]
            })
        );

        await run();
        expect(core.setFailed).toBeCalledWith("arn:aws:ecs:fake-region:account_id:task/arn is TASK_FAILED");
    });

    test('error is caught if run task fails with (wait-for-task-stopped: false) and with service', async () => {
        core.getInput = jest
        .fn(input => {
            if (input === 'task-definition') return 'task-definition.json';
            if (input === 'cluster') return 'somecluster';
            if (input === 'run-task') return 'true';
            if (input === 'wait-for-task-stopped') return 'false';
            if (input === 'run-task-launch-type') return 'FARGATE';
            if (input === 'run-task-container-overrides') return '[]';
            if (input === 'run-task-tags') return '[]';
            if (input === 'run-task-capacity-provider-strategy') return '[]';
            if (input === 'run-task-managed-ebs-volume-name') return '';
            if (input === 'run-task-managed-ebs-volume') return '{}';
            return '';
        });

        mockRunTask.mockImplementation(
            () => Promise.resolve({
                failures: [{
                    reason: 'TASK_FAILED',
                    arn: "arn:aws:ecs:fake-region:account_id:task/arn"
                }],
                tasks: [
                    {
                        containers: [
                            {
                                lastStatus: "RUNNING",
                                exitCode: 0,
                                reason: '',
                                taskArn: "arn:aws:ecs:fake-region:account_id:task/arn"
                            }
                        ],
                        desiredStatus: "RUNNING",
                        lastStatus: "STOPPED",
                        taskArn: "arn:aws:ecs:fake-region:account_id:task/arn"
                    }
                ]
            })
        );

        await run();
        expect(core.setFailed).toBeCalledWith("arn:aws:ecs:fake-region:account_id:task/arn is TASK_FAILED");
    });

    test('error caught if AppSpec file is not formatted correctly', async () => {
        mockEcsDescribeServices.mockImplementation(
            () => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deploymentController: {
                        type: 'CODE_DEPLOY'
                    }
                }]
            })
        );
        fs.readFileSync.mockReturnValue("hello: world");

        await run();

        expect(core.setFailed).toBeCalledWith("AppSpec file must include property 'resources'");
    });

    test('error is caught if service does not exist', async () => {
        mockEcsDescribeServices.mockImplementation(
            () => Promise.resolve({
                failures: [{
                    reason: 'MISSING',
                    arn: 'hello'
                }],
                services: []
            })
        );

        await run();

        expect(core.setFailed).toBeCalledWith('hello is MISSING');
    });

    test('error is caught if service is inactive', async () => {
        mockEcsDescribeServices.mockImplementation(
            () => Promise.resolve({
                failures: [],
                services: [{
                    status: 'INACTIVE'
                }]
            })
        );

        await run();

        expect(core.setFailed).toBeCalledWith('Service is INACTIVE');
    });

    test('error is caught if service uses external deployment controller', async () => {
        mockEcsDescribeServices.mockImplementation(
            () => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deploymentController: {
                        type: 'EXTERNAL'
                    }
                }]
            })
        );

        await run();

        expect(core.setFailed).toBeCalledWith('Unsupported deployment controller: EXTERNAL');
    });

    test('error is caught if task def registration fails', async () => {
        mockEcsRegisterTaskDef.mockImplementation(() => {
            throw new Error("Could not parse");
        });

        await run();

        expect(core.setFailed).toHaveBeenCalledTimes(2);
        expect(core.setFailed).toHaveBeenNthCalledWith(1, 'Failed to register task definition in ECS: Could not parse');
        expect(core.setFailed).toHaveBeenNthCalledWith(2, 'Could not parse');
    });

    test('propagate service tags from service', async () => {
        core.getInput = jest.fn(input => {
            if (input === 'task-definition') return 'task-definition.json';
            if (input === 'service') return 'service-456';
            if (input === 'cluster') return 'cluster-789';
            if (input === 'propagate-tags') return 'SERVICE';
            return '';
        });

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockEcsDescribeServices).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            services: ['service-456']
        });
        expect(mockEcsUpdateService).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            service: 'service-456',
            taskDefinition: 'task:def:arn',
            forceNewDeployment: false,
            enableECSManagedTags: null,
            propagateTags: 'SERVICE',
            volumeConfigurations: []
        });
    });

    test('update service with setting true to enableECSManagedTags', async () => {
        core.getInput = jest.fn(input => {
            if (input === 'task-definition') return 'task-definition.json';
            if (input === 'service') return 'service-456';
            if (input === 'cluster') return 'cluster-789';
            if (input === 'enable-ecs-managed-tags') return 'true';
            if (input === 'propagate-tags') return 'SERVICE';
            return '';
        });

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockEcsDescribeServices).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            services: ['service-456']
        });
        expect(mockEcsUpdateService).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            service: 'service-456',
            taskDefinition: 'task:def:arn',
            forceNewDeployment: false,
            enableECSManagedTags: true,
            propagateTags: 'SERVICE',
            volumeConfigurations: []
        });
    });

    test('update service with setting false to enableECSManagedTags', async () => {
        core.getInput = jest.fn(input => {
            if (input === 'task-definition') return 'task-definition.json';
            if (input === 'service') return 'service-456';
            if (input === 'cluster') return 'cluster-789';
            if (input === 'enable-ecs-managed-tags') return 'false';
            if (input === 'propagate-tags') return 'SERVICE';
            return '';
        });

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);

        expect(mockEcsRegisterTaskDef).toHaveBeenNthCalledWith(1, { family: 'task-def-family' });
        expect(core.setOutput).toHaveBeenNthCalledWith(1, 'task-definition-arn', 'task:def:arn');
        expect(mockEcsDescribeServices).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            services: ['service-456']
        });
        expect(mockEcsUpdateService).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            service: 'service-456',
            taskDefinition: 'task:def:arn',
            forceNewDeployment: false,
            enableECSManagedTags: false,
            propagateTags: 'SERVICE',
            volumeConfigurations: []
        });
    });

    test('update service with new EBS volume configuration', async () => {
        core.getInput = jest
            .fn()
            .mockImplementation((name) => {
                console.log(`Getting input for: ${name}`);
                const inputs = {
                    'task-definition': 'task-definition.json',
                    'service': 'service-456',
                    'cluster': 'cluster-789',
                    'service-managed-ebs-volume-name': 'ebs1',
                    'service-managed-ebs-volume': JSON.stringify({
                        filesystemType: "xfs",
                        roleArn: "arn:aws:iam::123:role/ebs-role",
                        encrypted: false,
                        sizeInGiB: 30
                    }),
                    'run-task': 'false'
                };
                return inputs[name] || '';
            });

        await run();

        expect(mockEcsUpdateService).toHaveBeenNthCalledWith(1, {
            cluster: 'cluster-789',
            service: 'service-456',
            taskDefinition: 'task:def:arn',
            forceNewDeployment: false,
            enableECSManagedTags: null,
            propagateTags: null,
            volumeConfigurations: [{
                name: 'ebs1',
                managedEBSVolume: {
                    filesystemType: "xfs",
                    roleArn: "arn:aws:iam::123:role/ebs-role",
                    encrypted: false,
                    sizeInGiB: 30
                }
            }]
        });
    });

    test('update existing EBS volume configuration in an ECS Service', async () => {
        // First create a service with initial EBS configuration
        core.getInput = jest
            .fn()
            .mockImplementation((name) => {
                const inputs = {
                    'task-definition': 'task-definition.json',
                    'service': 'service-456',
                    'cluster': 'cluster-789',
                    'service-managed-ebs-volume-name': 'ebs1',
                    'service-managed-ebs-volume': JSON.stringify({
                        filesystemType: "xfs",
                        roleArn: "arn:aws:iam::123:role/ebs-role",
                        encrypted: false,
                        sizeInGiB: 30
                    }),
                    'run-task': 'false'
                };
                return inputs[name] || '';
            });

        await run();

        // Then update the service with new EBS configuration
        core.getInput = jest
            .fn()
            .mockImplementation((name) => {
                const inputs = {
                    'task-definition': 'task-definition.json',
                    'service': 'service-456',
                    'cluster': 'cluster-789',
                    'service-managed-ebs-volume-name': 'ebs1',
                    'service-managed-ebs-volume': JSON.stringify({
                        filesystemType: "xfs",
                        roleArn: "arn:aws:iam::123:role/ebs-role",
                        encrypted: true,  // Changed
                        sizeInGiB: 50     // Changed
                    }),
                    'run-task': 'false'
                };
                return inputs[name] || '';
            });

        await run();

        // Verify the second call had the updated configuration
        expect(mockEcsUpdateService).toHaveBeenNthCalledWith(2, {
            cluster: 'cluster-789',
            service: 'service-456',
            taskDefinition: 'task:def:arn',
            forceNewDeployment: false,
            enableECSManagedTags: null,
            propagateTags: null,
            volumeConfigurations: [{
                name: 'ebs1',
                managedEBSVolume: {
                    filesystemType: "xfs",
                    roleArn: "arn:aws:iam::123:role/ebs-role",
                    encrypted: true,
                    sizeInGiB: 50
                }
            }]
        });
    });

    test('remove service EBS volume configuration', async () => {

        // First call - create service with EBS configuration
        core.getInput = jest
            .fn()
            .mockImplementation((name) => {
                const inputs = {
                    'task-definition': 'task-definition.json',
                    'service': 'service-456',
                    'cluster': 'cluster-789',
                    'service-managed-ebs-volume-name': 'ebs1',
                    'service-managed-ebs-volume': JSON.stringify({
                        filesystemType: "xfs",
                        roleArn: "arn:aws:iam::123:role/ebs-role",
                        encrypted: false,
                        sizeInGiB: 30
                    }),
                    'run-task': 'false'
                };
                return inputs[name] || '';
            });

        await run();

        // Second call - remove EBS configuration
        core.getInput = jest
            .fn()
            .mockImplementation((name) => {
                const inputs = {
                    'task-definition': 'task-definition.json',
                    'service': 'service-456',
                    'cluster': 'cluster-789',
                    'run-task': 'false'
                };
                return inputs[name] || '';
            });

        await run();

        // Verify both calls were made correctly
        expect(mockEcsUpdateService).toHaveBeenCalledTimes(2);

        // Verify first call had the EBS configuration
        expect(mockEcsUpdateService.mock.calls[0][0]).toEqual({
            cluster: 'cluster-789',
            service: 'service-456',
            taskDefinition: 'task:def:arn',
            forceNewDeployment: false,
            enableECSManagedTags: null,
            propagateTags: null,
            volumeConfigurations: [{
                name: 'ebs1',
                managedEBSVolume: {
                    filesystemType: "xfs",
                    roleArn: "arn:aws:iam::123:role/ebs-role",
                    encrypted: false,
                    sizeInGiB: 30
                }
            }]
        });

        // Verify second call had empty volume configurations
        expect(mockEcsUpdateService.mock.calls[1][0]).toEqual({
            cluster: 'cluster-789',
            service: 'service-456',
            taskDefinition: 'task:def:arn',
            forceNewDeployment: false,
            enableECSManagedTags: null,
            propagateTags: null,
            volumeConfigurations: []
        });
    });

    test('run task with EBS volume configuration', async () => {
        core.getInput = jest
            .fn()
            .mockImplementation((name) => {
                const inputs = {
                    'task-definition': 'task-definition.json',
                    'service': '',
                    'cluster': 'cluster-789',
                    'run-task': 'true',
                    'run-task-launch-type': 'EC2',
                    'run-task-managed-ebs-volume-name': 'ebs1',
                    'run-task-managed-ebs-volume': JSON.stringify({
                        filesystemType: "xfs",
                        roleArn: "arn:aws:iam::123:role/ebs-role",
                        encrypted: false,
                        sizeInGiB: 30
                    })
                };
                return inputs[name] || '';
            });

        await run();

        expect(mockRunTask).toHaveBeenCalledWith({
            cluster: 'cluster-789',
            taskDefinition: 'task:def:arn',
            startedBy: 'GitHub-Actions',
            capacityProviderStrategy: null,
            launchType: 'EC2',
            enableECSManagedTags: null,
            tags: [],
            overrides: {
                containerOverrides: []
            },
            networkConfiguration: null,
            volumeConfigurations: [{
                name: 'ebs1',
                managedEBSVolume: {
                    filesystemType: "xfs",
                    roleArn: "arn:aws:iam::123:role/ebs-role",
                    encrypted: false,
                    sizeInGiB: 30
                }
            }]
        });
    });

    test('fails if deployment is rolled back by circuit breaker', async () => {
        core.getInput = jest.fn(input => {
            if (input === 'task-definition') return 'task-definition.json';
            if (input === 'service') return 'service-456';
            if (input === 'cluster') return 'cluster-789';
            if (input === 'wait-for-service-stability') return 'true';
            return '';
        });

        mockEcsDescribeServices
            .mockImplementationOnce(() => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deployments: [{ id: 'deployment-old-1', status: 'PRIMARY', rolloutState: 'COMPLETED' }]
                }]
            }))
            .mockImplementationOnce(() => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deployments: [{ id: 'deployment-old-1', status: 'PRIMARY', rolloutState: 'COMPLETED' }]
                }]
            }));

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(1);
        expect(core.setFailed).toHaveBeenCalledWith(
            expect.stringContaining('not found after stabilization')
        );
    });

    test('fails if deployment rolloutState is FAILED', async () => {
        core.getInput = jest.fn(input => {
            if (input === 'task-definition') return 'task-definition.json';
            if (input === 'service') return 'service-456';
            if (input === 'cluster') return 'cluster-789';
            if (input === 'wait-for-service-stability') return 'true';
            return '';
        });

        mockEcsDescribeServices
            .mockImplementationOnce(() => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deployments: [{ id: 'deployment-old-1', status: 'PRIMARY', rolloutState: 'COMPLETED' }]
                }]
            }))
            .mockImplementationOnce(() => Promise.resolve({
                failures: [],
                services: [{
                    status: 'ACTIVE',
                    deployments: [
                        { id: 'deployment-old-1', status: 'PRIMARY', rolloutState: 'COMPLETED' },
                        { id: 'deployment-new-1', status: 'ACTIVE', rolloutState: 'FAILED', rolloutStateReason: 'Circuit breaker triggered' }
                    ]
                }]
            }));

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(1);
        expect(core.setFailed).toHaveBeenCalledWith(
            expect.stringContaining('FAILED')
        );
    });

    test('skips deployment verification when no new deployment is created', async () => {
        core.getInput = jest.fn(input => {
            if (input === 'task-definition') return 'task-definition.json';
            if (input === 'service') return 'service-456';
            if (input === 'cluster') return 'cluster-789';
            if (input === 'wait-for-service-stability') return 'true';
            return '';
        });

        // Same deployment ID before and after — no new deployment
        mockEcsUpdateService.mockImplementation(() => Promise.resolve({
            service: {
                deployments: [{
                    id: 'deployment-old-1',
                    status: 'PRIMARY',
                    rolloutState: 'COMPLETED'
                }]
            }
        }));

        await run();
        expect(core.setFailed).toHaveBeenCalledTimes(0);
        // describeServices should only be called once (before update), not for verification
        expect(mockEcsDescribeServices).toHaveBeenCalledTimes(1);
    });
});
