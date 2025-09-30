import * as cdk from "aws-cdk-lib";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as apigateway from "aws-cdk-lib/aws-apigateway";
import * as apigatewayv2 from "aws-cdk-lib/aws-apigatewayv2";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import * as logs from "aws-cdk-lib/aws-logs";
import * as opensearch from "aws-cdk-lib/aws-opensearchserverless";
import { Construct } from "constructs";
import { WebSocketLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import { WebSocketLambdaAuthorizer } from "aws-cdk-lib/aws-apigatewayv2-authorizers";

export class RagChatbotStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // ==================== STORAGE LAYER ====================

    // S3 Bucket for documents
    const documentsBucket = new s3.Bucket(this, "DocumentsBucket", {
      bucketName: `rag-chatbot-docs-${this.account}`,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      versioned: true,
      lifecycleRules: [
        {
          id: "DeleteOldVersions",
          noncurrentVersionExpiration: cdk.Duration.days(90),
        },
      ],
      cors: [
        {
          allowedMethods: [
            s3.HttpMethods.GET,
            s3.HttpMethods.PUT,
            s3.HttpMethods.POST,
          ],
          allowedOrigins: ["*"],
          allowedHeaders: ["*"],
          exposedHeaders: ["ETag"],
        },
      ],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // S3 Bucket for frontend hosting
    const frontendBucket = new s3.Bucket(this, "FrontendBucket", {
      bucketName: `rag-chatbot-frontend-${this.account}`,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    // ==================== DATABASE LAYER ====================

    // DynamoDB table for chat history
    const chatHistoryTable = new dynamodb.Table(this, "ChatHistoryTable", {
      tableName: "rag-chatbot-chat-history",
      partitionKey: { name: "userId", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "timestamp", type: dynamodb.AttributeType.NUMBER },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      pointInTimeRecovery: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Add GSI for session-based queries
    chatHistoryTable.addGlobalSecondaryIndex({
      indexName: "sessionId-index",
      partitionKey: { name: "sessionId", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "timestamp", type: dynamodb.AttributeType.NUMBER },
    });

    // DynamoDB table for WebSocket connections
    const connectionsTable = new dynamodb.Table(this, "ConnectionsTable", {
      tableName: "rag-chatbot-connections",
      partitionKey: {
        name: "connectionId",
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      timeToLiveAttribute: "ttl",
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // DynamoDB table for document metadata
    const documentsTable = new dynamodb.Table(this, "DocumentsTable", {
      tableName: "rag-chatbot-documents",
      partitionKey: { name: "documentId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // DynamoDB table for response caching
    const responseCacheTable = new dynamodb.Table(this, "ResponseCacheTable", {
      tableName: "rag-chatbot-response-cache",
      partitionKey: { name: "queryHash", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      timeToLiveAttribute: "ttl",
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ==================== VECTOR DATABASE ====================

    // OpenSearch Serverless collection for vector search
    const vectorCollection = new opensearch.CfnCollection(
      this,
      "VectorCollection",
      {
        name: "rag-chatbot-vectors",
        type: "VECTORSEARCH",
        description: "Vector embeddings for RAG chatbot",
      },
    );

    // Network policy for OpenSearch Serverless
    const networkPolicy = new opensearch.CfnSecurityPolicy(
      this,
      "NetworkPolicy",
      {
        name: "rag-chatbot-network-policy",
        type: "network",
        policy: JSON.stringify([
          {
            Rules: [
              {
                ResourceType: "collection",
                Resource: [`collection/${vectorCollection.name}`],
              },
            ],
            AllowFromPublic: true,
          },
        ]),
      },
    );

    // Encryption policy for OpenSearch Serverless
    const encryptionPolicy = new opensearch.CfnSecurityPolicy(
      this,
      "EncryptionPolicy",
      {
        name: "rag-chatbot-encryption-policy",
        type: "encryption",
        policy: JSON.stringify({
          Rules: [
            {
              ResourceType: "collection",
              Resource: [`collection/${vectorCollection.name}`],
            },
          ],
          AWSOwnedKey: true,
        }),
      },
    );

    vectorCollection.addDependency(networkPolicy);
    vectorCollection.addDependency(encryptionPolicy);

    // ==================== AUTHENTICATION ====================

    // Cognito User Pool
    const userPool = new cognito.UserPool(this, "UserPool", {
      userPoolName: "rag-chatbot-users",
      selfSignUpEnabled: true,
      signInAliases: {
        email: true,
      },
      autoVerify: {
        email: true,
      },
      passwordPolicy: {
        minLength: 8,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Cognito User Pool Client
    const userPoolClient = new cognito.UserPoolClient(this, "UserPoolClient", {
      userPool,
      authFlows: {
        userPassword: true,
        userSrp: true,
      },
      generateSecret: false,
      oAuth: {
        flows: {
          authorizationCodeGrant: true,
        },
        scopes: [
          cognito.OAuthScope.OPENID,
          cognito.OAuthScope.EMAIL,
          cognito.OAuthScope.PROFILE,
        ],
      },
    });

    // ==================== LAMBDA LAYERS ====================

    // Lambda layer for common dependencies
    // const dependenciesLayer = new lambda.LayerVersion(this, 'DependenciesLayer', {
    //   code: lambda.Code.fromAsset('../lambda/layers/dependencies'),
    //   compatibleRuntimes: [lambda.Runtime.PYTHON_3_12],
    //   description: 'Common dependencies for Lambda functions',
    // });

    // ==================== IAM ROLES ====================

    // IAM role for Lambda functions to access Bedrock
    const bedrockAccessRole = new iam.Role(this, "BedrockAccessRole", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          "service-role/AWSLambdaBasicExecutionRole",
        ),
        iam.ManagedPolicy.fromAwsManagedPolicyName("AWSXRayDaemonWriteAccess"),
      ],
    });

    bedrockAccessRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "bedrock:InvokeModel",
          "bedrock:InvokeModelWithResponseStream",
        ],
        resources: [
          `arn:aws:bedrock:${this.region}::foundation-model/anthropic.claude-3-sonnet-20240229-v1:0`,
          `arn:aws:bedrock:${this.region}::foundation-model/amazon.titan-embed-text-v1`,
        ],
      }),
    );

    // Add OpenSearch Serverless permissions
    bedrockAccessRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "aoss:APIAccessAll",
        ],
        resources: [`arn:aws:aoss:${this.region}:${this.account}:collection/*`],
      }),
    );

    // Data access policy for OpenSearch Serverless
    const dataAccessPolicy = new opensearch.CfnAccessPolicy(
      this,
      "DataAccessPolicy",
      {
        name: "rag-chatbot-data-access",
        type: "data",
        policy: JSON.stringify([
          {
            Rules: [
              {
                ResourceType: "collection",
                Resource: [`collection/${vectorCollection.name}`],
                Permission: [
                  "aoss:CreateCollectionItems",
                  "aoss:UpdateCollectionItems",
                  "aoss:DescribeCollectionItems",
                ],
              },
              {
                ResourceType: "index",
                Resource: [`index/${vectorCollection.name}/*`],
                Permission: [
                  "aoss:CreateIndex",
                  "aoss:UpdateIndex",
                  "aoss:DescribeIndex",
                  "aoss:ReadDocument",
                  "aoss:WriteDocument",
                ],
              },
            ],
            Principal: [bedrockAccessRole.roleArn],
          },
        ]),
      },
    );

    // ==================== LAMBDA FUNCTIONS ====================

    // Document processor Lambda
    const documentProcessor = new lambda.Function(this, "DocumentProcessor", {
      functionName: "rag-chatbot-document-processor",
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: "index.handler",
      code: lambda.Code.fromAsset("../lambda/document-processor", {
        bundling: {
          image: lambda.Runtime.PYTHON_3_12.bundlingImage,
          command: [
            "bash",
            "-c",
            "python -m pip install -r requirements.txt --target /asset-output --platform manylinux2014_x86_64 --only-binary=:all: && cp index.py /asset-output/",
          ],
        },
      }),
      timeout: cdk.Duration.minutes(15),
      memorySize: 3008,
      role: bedrockAccessRole,
      // layers: [dependenciesLayer],
      environment: {
        OPENSEARCH_ENDPOINT: vectorCollection.attrCollectionEndpoint,
        DOCUMENTS_TABLE: documentsTable.tableName,
        BEDROCK_REGION: this.region,
        EMBEDDING_MODEL: "amazon.titan-embed-text-v1",
        CHUNK_SIZE: "512",
        CHUNK_OVERLAP: "50",
      },
      tracing: lambda.Tracing.ACTIVE,
      logRetention: logs.RetentionDays.ONE_WEEK,
    });

    documentsBucket.grantRead(documentProcessor);
    documentsTable.grantWriteData(documentProcessor);

    // Ensure data access policy is created before Lambda tries to access OpenSearch
    documentProcessor.node.addDependency(dataAccessPolicy);

    // Add S3 trigger
    documentProcessor.addEventSource(
      new cdk.aws_lambda_event_sources.S3EventSource(documentsBucket, {
        events: [s3.EventType.OBJECT_CREATED],
        filters: [{ suffix: ".pdf" }],
      }),
    );

    // Chat handler Lambda
    const chatHandler = new lambda.Function(this, "ChatHandler", {
      functionName: "rag-chatbot-chat-handler",
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: "index.handler",
      code: lambda.Code.fromAsset("../lambda/chat-handler"),
      timeout: cdk.Duration.seconds(30),
      memorySize: 1024,
      role: bedrockAccessRole,
      // layers: [dependenciesLayer],
      environment: {
        OPENSEARCH_ENDPOINT: vectorCollection.attrCollectionEndpoint,
        CHAT_HISTORY_TABLE: chatHistoryTable.tableName,
        RESPONSE_CACHE_TABLE: responseCacheTable.tableName,
        BEDROCK_REGION: this.region,
        CLAUDE_MODEL: "anthropic.claude-3-sonnet-20240229-v1:0",
        EMBEDDING_MODEL: "amazon.titan-embed-text-v1",
        MAX_TOKENS: "2048",
        TEMPERATURE: "0.7",
        TOP_K_RESULTS: "5",
      },
      tracing: lambda.Tracing.ACTIVE,
      logRetention: logs.RetentionDays.ONE_WEEK,
    });

    chatHistoryTable.grantReadWriteData(chatHandler);
    responseCacheTable.grantReadWriteData(chatHandler);

    // WebSocket connect handler
    const connectHandler = new lambda.Function(this, "ConnectHandler", {
      functionName: "rag-chatbot-websocket-connect",
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: "index.handler",
      code: lambda.Code.fromAsset("../lambda/websocket-connect"),
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: {
        CONNECTIONS_TABLE: connectionsTable.tableName,
      },
      tracing: lambda.Tracing.ACTIVE,
      logRetention: logs.RetentionDays.ONE_WEEK,
    });

    connectionsTable.grantWriteData(connectHandler);

    // WebSocket disconnect handler
    const disconnectHandler = new lambda.Function(this, "DisconnectHandler", {
      functionName: "rag-chatbot-websocket-disconnect",
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: "index.handler",
      code: lambda.Code.fromAsset("../lambda/websocket-disconnect"),
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: {
        CONNECTIONS_TABLE: connectionsTable.tableName,
      },
      tracing: lambda.Tracing.ACTIVE,
      logRetention: logs.RetentionDays.ONE_WEEK,
    });

    connectionsTable.grantWriteData(disconnectHandler);

    // WebSocket message handler
    const messageHandler = new lambda.Function(this, "MessageHandler", {
      functionName: "rag-chatbot-websocket-message",
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: "index.handler",
      code: lambda.Code.fromAsset("../lambda/websocket-message", {
        bundling: {
          image: lambda.Runtime.PYTHON_3_12.bundlingImage,
          command: [
            "bash",
            "-c",
            "pip install -r requirements.txt --target /asset-output && cp index.py /asset-output/",
          ],
        },
      }),
      timeout: cdk.Duration.seconds(30),
      memorySize: 1024,
      role: bedrockAccessRole,
      // layers: [dependenciesLayer],
      environment: {
        CONNECTIONS_TABLE: connectionsTable.tableName,
        OPENSEARCH_ENDPOINT: vectorCollection.attrCollectionEndpoint,
        CHAT_HISTORY_TABLE: chatHistoryTable.tableName,
        RESPONSE_CACHE_TABLE: responseCacheTable.tableName,
        BEDROCK_REGION: this.region,
        CLAUDE_MODEL: "anthropic.claude-3-sonnet-20240229-v1:0",
        EMBEDDING_MODEL: "amazon.titan-embed-text-v1",
        MAX_TOKENS: "2048",
        TEMPERATURE: "0.7",
        TOP_K_RESULTS: "5",
      },
      tracing: lambda.Tracing.ACTIVE,
      logRetention: logs.RetentionDays.ONE_WEEK,
    });

    connectionsTable.grantReadData(messageHandler);
    chatHistoryTable.grantReadWriteData(messageHandler);
    responseCacheTable.grantReadWriteData(messageHandler);

    // Ensure data access policy is created before Lambda tries to access OpenSearch
    messageHandler.node.addDependency(dataAccessPolicy);

    // WebSocket authorizer
    const authorizerHandler = new lambda.Function(this, "AuthorizerHandler", {
      functionName: "rag-chatbot-websocket-authorizer",
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: "index.handler",
      code: lambda.Code.fromAsset("../lambda/websocket-authorizer", {
        bundling: {
          image: lambda.Runtime.PYTHON_3_12.bundlingImage,
          command: [
            "bash",
            "-c",
            "python -m pip install -r requirements.txt --target /asset-output --platform manylinux2014_x86_64 --only-binary=:all: && cp index.py /asset-output/",
          ],
        },
      }),
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: {
        USER_POOL_ID: userPool.userPoolId,
        CLIENT_ID: userPoolClient.userPoolClientId,
      },
      tracing: lambda.Tracing.ACTIVE,
      logRetention: logs.RetentionDays.ONE_WEEK,
    });

    // Document upload handler
    const uploadHandler = new lambda.Function(this, "UploadHandler", {
      functionName: "rag-chatbot-document-upload",
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: "index.handler",
      code: lambda.Code.fromAsset("../lambda/document-upload"),
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: {
        DOCUMENTS_BUCKET: documentsBucket.bucketName,
        DOCUMENTS_TABLE: documentsTable.tableName,
      },
      tracing: lambda.Tracing.ACTIVE,
      logRetention: logs.RetentionDays.ONE_WEEK,
    });

    documentsBucket.grantPut(uploadHandler);
    documentsTable.grantWriteData(uploadHandler);

    // ==================== API GATEWAY ====================

    // REST API Gateway
    const restApi = new apigateway.RestApi(this, "RestApi", {
      restApiName: "rag-chatbot-api",
      description: "REST API for RAG Chatbot",
      deployOptions: {
        stageName: "prod",
        tracingEnabled: true,
        loggingLevel: apigateway.MethodLoggingLevel.INFO,
        throttlingBurstLimit: 100,
        throttlingRateLimit: 50,
      },
      defaultCorsPreflightOptions: {
        allowOrigins: apigateway.Cors.ALL_ORIGINS,
        allowMethods: apigateway.Cors.ALL_METHODS,
        allowHeaders: ["Content-Type", "Authorization"],
      },
    });

    // Cognito authorizer
    const authorizer = new apigateway.CognitoUserPoolsAuthorizer(
      this,
      "Authorizer",
      {
        cognitoUserPools: [userPool],
      },
    );

    // Upload endpoint
    const upload = restApi.root.addResource("upload");
    upload.addMethod("POST", new apigateway.LambdaIntegration(uploadHandler), {
      authorizer,
      authorizationType: apigateway.AuthorizationType.COGNITO,
    });

    // WebSocket API Gateway
    const webSocketApi = new apigatewayv2.WebSocketApi(this, "WebSocketApi", {
      apiName: "rag-chatbot-websocket",
      description: "WebSocket API for real-time chat",
      connectRouteOptions: {
        integration: new WebSocketLambdaIntegration(
          "ConnectIntegration",
          connectHandler,
        ),
        authorizer: new WebSocketLambdaAuthorizer(
          "Authorizer",
          authorizerHandler,
          {
            identitySource: ["route.request.querystring.token"],
          },
        ),
      },
      disconnectRouteOptions: {
        integration: new WebSocketLambdaIntegration(
          "DisconnectIntegration",
          disconnectHandler,
        ),
      },
      defaultRouteOptions: {
        integration: new WebSocketLambdaIntegration(
          "MessageIntegration",
          messageHandler,
        ),
      },
    });

    const webSocketStage = new apigatewayv2.WebSocketStage(
      this,
      "WebSocketStage",
      {
        webSocketApi,
        stageName: "prod",
        autoDeploy: true,
        throttle: {
          rateLimit: 100,
          burstLimit: 50,
        },
      },
    );

    // Grant WebSocket API invoke permissions
    messageHandler.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["execute-api:ManageConnections"],
        resources: [
          `arn:aws:execute-api:${this.region}:${this.account}:${webSocketApi.apiId}/${webSocketStage.stageName}/POST/@connections/*`,
        ],
      }),
    );

    // ==================== CLOUDFRONT DISTRIBUTION ====================

    const distribution = new cloudfront.Distribution(this, "Distribution", {
      defaultBehavior: {
        origin: new origins.S3Origin(frontendBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        compress: true,
      },
      defaultRootObject: "index.html",
      errorResponses: [
        {
          httpStatus: 403,
          responseHttpStatus: 200,
          responsePagePath: "/index.html",
        },
        {
          httpStatus: 404,
          responseHttpStatus: 200,
          responsePagePath: "/index.html",
        },
      ],
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
    });

    new s3deploy.BucketDeployment(this, "DeployFrontend", {
      sources: [s3deploy.Source.asset("../frontend/build")],
      destinationBucket: frontendBucket,
      distribution,
      distributionPaths: ["/*"],
    });
    // ==================== OUTPUTS ====================

    new cdk.CfnOutput(this, "UserPoolId", {
      value: userPool.userPoolId,
      description: "Cognito User Pool ID",
    });

    new cdk.CfnOutput(this, "UserPoolClientId", {
      value: userPoolClient.userPoolClientId,
      description: "Cognito User Pool Client ID",
    });

    new cdk.CfnOutput(this, "RestApiUrl", {
      value: restApi.url,
      description: "REST API URL",
    });

    new cdk.CfnOutput(this, "WebSocketUrl", {
      value: webSocketStage.url,
      description: "WebSocket API URL",
    });

    new cdk.CfnOutput(this, "CloudFrontUrl", {
      value: `https://${distribution.distributionDomainName}`,
      description: "CloudFront Distribution URL",
    });

    new cdk.CfnOutput(this, "DocumentsBucketName", {
      value: documentsBucket.bucketName,
      description: "Documents S3 Bucket Name",
    });

    new cdk.CfnOutput(this, "FrontendBucketName", {
      value: frontendBucket.bucketName,
      description: "Frontend S3 Bucket Name",
    });

    new cdk.CfnOutput(this, "OpenSearchEndpoint", {
      value: vectorCollection.attrCollectionEndpoint,
      description: "OpenSearch Serverless Collection Endpoint",
    });
  }
}
