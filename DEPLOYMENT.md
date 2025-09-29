# RAG Chatbot Deployment Guide

This guide provides step-by-step instructions for deploying the RAG chatbot application to AWS.

## Prerequisites

- AWS Account with appropriate permissions
- AWS CLI configured with credentials
- Node.js 18+ and npm installed
- Python 3.12 installed
- AWS CDK CLI installed (`npm install -g aws-cdk`)
- Git installed

## Architecture Overview

The application consists of:
- **Frontend**: React SPA hosted on S3 + CloudFront
- **Backend**: Serverless Lambda functions
- **Database**: DynamoDB for chat history, metadata, and caching
- **Vector Store**: OpenSearch Serverless for embeddings
- **AI/ML**: Amazon Bedrock (Claude 3 Sonnet + Titan Embeddings)
- **Authentication**: Amazon Cognito
- **APIs**: API Gateway (REST + WebSocket)

## Deployment Steps

### 1. Clone and Setup Repository

```bash
git clone <your-repo-url>
cd rag-chatbot
```

### 2. Bootstrap AWS CDK (First Time Only)

```bash
cd cdk
npm install
cdk bootstrap aws://ACCOUNT-NUMBER/REGION
```

Replace `ACCOUNT-NUMBER` with your AWS account ID and `REGION` with your desired region (e.g., us-east-1).

### 3. Prepare Lambda Functions

Each Lambda function needs its dependencies packaged:

```bash
# Document Processor
cd ../lambda/document-processor
pip install -r requirements.txt -t .

# WebSocket Message Handler
cd ../websocket-message
pip install -r requirements.txt -t .

# WebSocket Authorizer
cd ../websocket-authorizer
pip install -r requirements.txt -t .
```

**Note**: For production, create Lambda layers to reduce deployment package size:

```bash
cd lambda/layers/dependencies
mkdir python
pip install -r requirements.txt -t python/
```

### 4. Deploy Infrastructure

```bash
cd ../../cdk
npm run build
cdk deploy
```

This will:
1. Create all AWS resources
2. Deploy Lambda functions
3. Configure API Gateway endpoints
4. Set up Cognito user pool
5. Create OpenSearch Serverless collection

**Expected deployment time**: 15-20 minutes

The deployment will output important values:
- UserPoolId
- UserPoolClientId
- RestApiUrl
- WebSocketUrl
- CloudFrontUrl
- DocumentsBucketName
- OpenSearchEndpoint

**Save these outputs** - you'll need them for frontend configuration.

### 5. Initialize OpenSearch Index

After deployment, the OpenSearch index will be created automatically when the first document is uploaded. However, you can verify the collection is ready:

```bash
aws opensearchserverless list-collections --region us-east-1
```

### 6. Configure and Deploy Frontend

```bash
cd ../frontend
npm install

# Create .env file from template
cp .env.example .env
```

Edit `.env` with the values from CDK outputs:

```env
REACT_APP_AWS_REGION=us-east-1
REACT_APP_USER_POOL_ID=<UserPoolId from CDK output>
REACT_APP_USER_POOL_CLIENT_ID=<UserPoolClientId from CDK output>
REACT_APP_REST_API_URL=<RestApiUrl from CDK output>
REACT_APP_WEBSOCKET_URL=<WebSocketUrl from CDK output>
```

Build and deploy frontend:

```bash
npm run build

# Upload to S3
aws s3 sync build/ s3://<FrontendBucketName from CDK output>

# Invalidate CloudFront cache
aws cloudfront create-invalidation \
  --distribution-id <CloudFront Distribution ID> \
  --paths "/*"
```

### 7. Create Initial User

```bash
aws cognito-idp admin-create-user \
  --user-pool-id <UserPoolId> \
  --username admin@example.com \
  --user-attributes Name=email,Value=admin@example.com \
  --temporary-password "TempPassword123!" \
  --message-action SUPPRESS
```

The user will be prompted to change password on first login.

### 8. Test Deployment

1. Navigate to CloudFront URL from outputs
2. Sign in with created user
3. Upload a test PDF document
4. Wait for processing (check CloudWatch Logs)
5. Ask a question related to the document

## Post-Deployment Configuration

### Enable Amazon Bedrock Models

Ensure you have access to required models:

```bash
# List available models
aws bedrock list-foundation-models --region us-east-1

# Request model access if needed (via AWS Console)
# Navigate to: Amazon Bedrock > Model access
# Enable: Claude 3 Sonnet and Titan Embeddings G1 - Text
```

### Configure Rate Limiting

Default limits are configured in the CDK stack:
- REST API: 50 requests/second, 100 burst
- WebSocket: 100 messages/second, 50 burst

Adjust in `rag-chatbot-stack.ts` if needed.

### Set Up CloudWatch Alarms

```bash
# Lambda error alarm
aws cloudwatch put-metric-alarm \
  --alarm-name rag-chatbot-lambda-errors \
  --alarm-description "Alert on Lambda errors" \
  --metric-name Errors \
  --namespace AWS/Lambda \
  --statistic Sum \
  --period 300 \
  --evaluation-periods 1 \
  --threshold 5 \
  --comparison-operator GreaterThanThreshold

# DynamoDB throttle alarm
aws cloudwatch put-metric-alarm \
  --alarm-name rag-chatbot-dynamodb-throttles \
  --alarm-description "Alert on DynamoDB throttling" \
  --metric-name UserErrors \
  --namespace AWS/DynamoDB \
  --statistic Sum \
  --period 300 \
  --evaluation-periods 1 \
  --threshold 10 \
  --comparison-operator GreaterThanThreshold
```

### Configure Log Retention

Logs are retained for 7 days by default. Adjust in CDK stack:

```typescript
logRetention: logs.RetentionDays.ONE_MONTH
```

## Verification Checklist

- [ ] CDK deployment completed successfully
- [ ] All Lambda functions deployed
- [ ] API Gateway endpoints accessible
- [ ] Cognito user pool created
- [ ] OpenSearch collection active
- [ ] Frontend accessible via CloudFront
- [ ] User can sign in
- [ ] Document upload works
- [ ] Document processing completes (check CloudWatch Logs)
- [ ] Chat queries return responses
- [ ] WebSocket connection stable

## Monitoring

### CloudWatch Logs

Log groups created:
- `/aws/lambda/rag-chatbot-document-processor`
- `/aws/lambda/rag-chatbot-chat-handler`
- `/aws/lambda/rag-chatbot-websocket-message`
- `/aws/lambda/rag-chatbot-websocket-connect`
- `/aws/lambda/rag-chatbot-websocket-disconnect`
- `/aws/lambda/rag-chatbot-document-upload`

### X-Ray Tracing

Lambda functions have X-Ray tracing enabled. View traces:

```bash
aws xray get-service-graph --start-time <timestamp> --end-time <timestamp>
```

### Metrics to Monitor

1. **Lambda**:
   - Invocations
   - Errors
   - Duration
   - Throttles

2. **API Gateway**:
   - 4XX errors
   - 5XX errors
   - Latency
   - WebSocket connections

3. **DynamoDB**:
   - Read/Write capacity
   - Throttled requests
   - Latency

4. **Bedrock**:
   - Model invocations
   - Throttling
   - Latency

## Troubleshooting

### Lambda Function Fails to Connect to OpenSearch

**Issue**: Lambda timeout or connection errors

**Solution**:
1. Verify OpenSearch collection is active
2. Check data access policy includes Lambda execution role
3. Ensure Lambda has network access (if in VPC)

```bash
aws opensearchserverless get-access-policy \
  --name rag-chatbot-data-access \
  --type data
```

### Document Processing Fails

**Issue**: PDFs not being processed

**Solution**:
1. Check CloudWatch Logs for document-processor Lambda
2. Verify S3 event trigger is configured
3. Test PDF extraction manually:

```python
import PyPDF2
with open('test.pdf', 'rb') as f:
    reader = PyPDF2.PdfReader(f)
    print(reader.pages[0].extract_text())
```

### WebSocket Connection Fails

**Issue**: Frontend can't connect to WebSocket

**Solution**:
1. Verify WebSocket URL in frontend .env
2. Check Cognito token is valid
3. Test WebSocket connection:

```bash
wscat -c "wss://<websocket-url>?token=<jwt-token>"
```

### High Bedrock Costs

**Issue**: Unexpected Bedrock charges

**Solution**:
1. Implement response caching (already configured)
2. Reduce MAX_TOKENS environment variable
3. Limit chat history context
4. Monitor usage:

```bash
aws ce get-cost-and-usage \
  --time-period Start=2024-01-01,End=2024-01-31 \
  --granularity MONTHLY \
  --metrics BlendedCost \
  --filter file://bedrock-filter.json
```

## Cost Optimization

### Expected Monthly Costs (Moderate Usage)

Assuming:
- 100 active users/month
- 1000 queries/month
- 100 documents (10GB storage)

| Service | Cost |
|---------|------|
| Lambda | $5-10 |
| API Gateway | $3-5 |
| DynamoDB | $5-10 |
| OpenSearch Serverless | $70-90 |
| S3 | $1-2 |
| CloudFront | $1-2 |
| Bedrock (Claude) | $20-50 |
| Bedrock (Embeddings) | $5-10 |
| **Total** | **$110-180** |

### Cost Reduction Strategies

1. **Enable Response Caching**: Already configured, reduces Bedrock calls by 30-50%

2. **Reduce OpenSearch Capacity Units**:
   - Start with minimum OCUs
   - Scale based on actual usage

3. **Use Reserved Capacity**: For predictable workloads

4. **Implement Request Throttling**: Prevent abuse

5. **Optimize Document Chunking**: Fewer, larger chunks reduce storage and search costs

6. **Set TTL on Cache**: Already configured (24 hours)

7. **Use Lifecycle Policies**: Archive old documents to S3 Glacier

## Security Best Practices

### 1. Rotate Credentials Regularly

```bash
# Rotate Cognito app client secret (if using)
aws cognito-idp update-user-pool-client \
  --user-pool-id <pool-id> \
  --client-id <client-id> \
  --generate-secret
```

### 2. Enable MFA for Cognito Users

```bash
aws cognito-idp set-user-pool-mfa-config \
  --user-pool-id <pool-id> \
  --mfa-configuration OPTIONAL \
  --software-token-mfa-configuration Enabled=true
```

### 3. Implement IP Whitelisting (Optional)

Add to API Gateway resource policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": "*",
      "Action": "execute-api:Invoke",
      "Resource": "*",
      "Condition": {
        "IpAddress": {
          "aws:SourceIp": ["1.2.3.4/32", "5.6.7.8/32"]
        }
      }
    }
  ]
}
```

### 4. Enable CloudTrail

```bash
aws cloudtrail create-trail \
  --name rag-chatbot-trail \
  --s3-bucket-name <trail-bucket> \
  --is-multi-region-trail
```

### 5. Configure S3 Bucket Policies

Already configured with:
- Block public access
- Encryption at rest
- Versioning enabled
- Access logging

## Backup and Disaster Recovery

### DynamoDB Backups

Enable point-in-time recovery (already configured):

```bash
aws dynamodb update-continuous-backups \
  --table-name rag-chatbot-chat-history \
  --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true
```

Create on-demand backup:

```bash
aws dynamodb create-backup \
  --table-name rag-chatbot-chat-history \
  --backup-name manual-backup-$(date +%Y%m%d)
```

### S3 Versioning

Already enabled. Recover deleted objects:

```bash
aws s3api list-object-versions \
  --bucket <bucket-name> \
  --prefix <key>
```

### OpenSearch Snapshots

Create manual snapshot:

```bash
# Configure snapshot repository first
aws opensearchserverless create-collection-snapshot \
  --collection-name rag-chatbot-vectors
```

## Scaling Considerations

### Horizontal Scaling

Lambda auto-scales by default. Configure reserved concurrency for critical functions:

```bash
aws lambda put-function-concurrency \
  --function-name rag-chatbot-websocket-message \
  --reserved-concurrent-executions 100
```

### DynamoDB Auto Scaling

Already using on-demand mode. For predictable workloads, consider provisioned capacity with auto-scaling.

### OpenSearch Capacity

Monitor OCU usage:

```bash
aws cloudwatch get-metric-statistics \
  --namespace AWS/AOSS \
  --metric-name SearchOCU \
  --dimensions Name=CollectionId,Value=<collection-id> \
  --start-time 2024-01-01T00:00:00Z \
  --end-time 2024-01-31T23:59:59Z \
  --period 3600 \
  --statistics Average
```

## Updating the Application

### Update Lambda Functions

```bash
cd lambda/document-processor
zip -r function.zip .
aws lambda update-function-code \
  --function-name rag-chatbot-document-processor \
  --zip-file fileb://function.zip
```

### Update CDK Stack

```bash
cd cdk
npm run build
cdk diff  # Review changes
cdk deploy
```

### Update Frontend

```bash
cd frontend
npm run build
aws s3 sync build/ s3://<bucket-name> --delete
aws cloudfront create-invalidation \
  --distribution-id <dist-id> \
  --paths "/*"
```

## Cleanup

To remove all resources:

```bash
cd cdk
cdk destroy
```

**Warning**: This will delete all data. Backup DynamoDB tables and S3 buckets first.

Manual cleanup required:
- CloudWatch Logs (retained by default)
- S3 buckets with versioning
- Cognito user pool (has deletion protection)

## Support and Resources

- [AWS CDK Documentation](https://docs.aws.amazon.com/cdk/)
- [Amazon Bedrock Documentation](https://docs.aws.amazon.com/bedrock/)
- [OpenSearch Serverless Documentation](https://docs.aws.amazon.com/opensearch-service/latest/developerguide/serverless.html)
- [AWS Well-Architected Framework](https://aws.amazon.com/architecture/well-architected/)

## Next Steps

1. Configure custom domain with Route 53
2. Set up CI/CD pipeline with GitHub Actions or AWS CodePipeline
3. Implement advanced monitoring with custom CloudWatch dashboards
4. Add analytics and usage tracking
5. Implement document versioning and history
6. Add support for additional file formats
7. Implement fine-grained access control for documents
8. Add conversation export functionality