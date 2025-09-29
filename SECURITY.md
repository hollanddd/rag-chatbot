# Security Implementation Guide

This document outlines the security measures implemented in the RAG chatbot architecture and provides guidelines for maintaining a secure deployment.

## Security Architecture Overview

```
┌─────────────────────────────────────────────────────────────────┐
│                       SECURITY LAYERS                            │
├─────────────────────────────────────────────────────────────────┤
│ 1. Network Security (CloudFront, VPC, Security Groups)          │
│ 2. Authentication & Authorization (Cognito, IAM)                 │
│ 3. Data Encryption (At Rest & In Transit)                       │
│ 4. Access Control (Resource Policies, Least Privilege)          │
│ 5. Monitoring & Audit (CloudTrail, CloudWatch, GuardDuty)       │
│ 6. Application Security (Input Validation, Rate Limiting)       │
└─────────────────────────────────────────────────────────────────┘
```

---

## 1. Authentication & Authorization

### Amazon Cognito Configuration

**User Pool Security Settings**:
```typescript
passwordPolicy: {
  minLength: 8,
  requireLowercase: true,
  requireUppercase: true,
  requireDigits: true,
  requireSymbols: true,
}
```

**MFA Configuration** (Recommended):
```bash
aws cognito-idp set-user-pool-mfa-config \
  --user-pool-id <pool-id> \
  --mfa-configuration REQUIRED \
  --software-token-mfa-configuration Enabled=true \
  --sms-mfa-configuration SmsConfiguration={SnsCallerArn=arn:aws:iam::...,ExternalId=...}
```

**Account Takeover Protection**:
```bash
aws cognito-idp set-risk-configuration \
  --user-pool-id <pool-id> \
  --account-takeover-risk-configuration '{
    "NotifyConfiguration": {
      "From": "security@yourdomain.com",
      "ReplyTo": "security@yourdomain.com",
      "SourceArn": "arn:aws:ses:...",
      "BlockEmail": {
        "Subject": "Suspicious Activity Detected",
        "HtmlBody": "...",
        "TextBody": "..."
      }
    },
    "Actions": {
      "HighAction": {"Notify": true, "EventAction": "BLOCK"},
      "MediumAction": {"Notify": true, "EventAction": "MFA_IF_CONFIGURED"},
      "LowAction": {"Notify": true, "EventAction": "NO_ACTION"}
    }
  }'
```

### JWT Token Validation

**Lambda Authorizer Implementation**:
```python
# lambda/websocket-authorizer/index.py
import jwt
from jwt import PyJWKClient

def verify_token(token: str) -> dict:
    jwks_client = PyJWKClient(JWKS_URL)
    signing_key = jwks_client.get_signing_key_from_jwt(token)

    decoded = jwt.decode(
        token,
        signing_key.key,
        algorithms=['RS256'],
        audience=CLIENT_ID,
        options={
            'verify_exp': True,
            'verify_iat': True,
            'verify_aud': True,
            'verify_iss': True
        }
    )

    # Additional checks
    if decoded.get('token_use') != 'id':
        raise Exception('Invalid token use')

    return decoded
```

### IAM Roles and Policies (Least Privilege)

**Lambda Execution Role**:
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "bedrock:InvokeModel",
        "bedrock:InvokeModelWithResponseStream"
      ],
      "Resource": [
        "arn:aws:bedrock:${Region}::foundation-model/anthropic.claude-3-sonnet-20240229-v1:0",
        "arn:aws:bedrock:${Region}::foundation-model/amazon.titan-embed-text-v1"
      ]
    },
    {
      "Effect": "Allow",
      "Action": [
        "dynamodb:PutItem",
        "dynamodb:GetItem",
        "dynamodb:Query"
      ],
      "Resource": [
        "arn:aws:dynamodb:${Region}:${Account}:table/rag-chatbot-chat-history",
        "arn:aws:dynamodb:${Region}:${Account}:table/rag-chatbot-chat-history/index/*"
      ]
    },
    {
      "Effect": "Allow",
      "Action": [
        "s3:GetObject"
      ],
      "Resource": "arn:aws:s3:::rag-chatbot-docs-${Account}/*",
      "Condition": {
        "StringEquals": {
          "s3:ExistingObjectTag/processed": "true"
        }
      }
    }
  ]
}
```

**S3 Bucket Policy** (Deny unencrypted uploads):
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DenyUnencryptedObjectUploads",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "s3:PutObject",
      "Resource": "arn:aws:s3:::rag-chatbot-docs-${Account}/*",
      "Condition": {
        "StringNotEquals": {
          "s3:x-amz-server-side-encryption": "AES256"
        }
      }
    },
    {
      "Sid": "DenyInsecureTransport",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "s3:*",
      "Resource": [
        "arn:aws:s3:::rag-chatbot-docs-${Account}",
        "arn:aws:s3:::rag-chatbot-docs-${Account}/*"
      ],
      "Condition": {
        "Bool": {
          "aws:SecureTransport": "false"
        }
      }
    }
  ]
}
```

---

## 2. Data Encryption

### Encryption at Rest

**S3 Buckets**:
- Server-side encryption (SSE-S3) enabled by default
- Optional: Use KMS for customer-managed keys

```typescript
const documentsBucket = new s3.Bucket(this, 'DocumentsBucket', {
  encryption: s3.BucketEncryption.KMS,
  encryptionKey: kmsKey, // Optional customer-managed key
  bucketKeyEnabled: true, // Reduce KMS costs
});
```

**DynamoDB Tables**:
- Encryption at rest enabled (AWS managed)
- Optional: Customer-managed KMS keys

```typescript
const chatHistoryTable = new dynamodb.Table(this, 'ChatHistoryTable', {
  encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
  encryptionKey: kmsKey,
});
```

**OpenSearch Serverless**:
- Encryption enforced by default (cannot be disabled)
- AWS owned keys used

### Encryption in Transit

**All communications use TLS 1.2+**:
- CloudFront: TLS 1.2 minimum
- API Gateway: TLS 1.2 minimum
- WebSocket: WSS (WebSocket Secure)
- Bedrock: HTTPS only
- DynamoDB: HTTPS only

**API Gateway TLS Configuration**:
```bash
aws apigateway update-domain-name \
  --domain-name api.yourdomain.com \
  --patch-operations op=replace,path=/securityPolicy,value=TLS_1_2
```

### KMS Key Management (Optional Enhancement)

**Create Customer-Managed Key**:
```bash
aws kms create-key \
  --description "RAG Chatbot Master Key" \
  --key-policy file://kms-policy.json

aws kms create-alias \
  --alias-name alias/rag-chatbot \
  --target-key-id <key-id>
```

**Key Policy**:
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "Enable IAM User Permissions",
      "Effect": "Allow",
      "Principal": {
        "AWS": "arn:aws:iam::${Account}:root"
      },
      "Action": "kms:*",
      "Resource": "*"
    },
    {
      "Sid": "Allow Lambda to decrypt",
      "Effect": "Allow",
      "Principal": {
        "AWS": "arn:aws:iam::${Account}:role/rag-chatbot-lambda-role"
      },
      "Action": [
        "kms:Decrypt",
        "kms:DescribeKey"
      ],
      "Resource": "*"
    }
  ]
}
```

**Automatic Key Rotation**:
```bash
aws kms enable-key-rotation --key-id <key-id>
```

---

## 3. Network Security

### CloudFront Security Headers

**Implementation**:
```typescript
const responseHeadersPolicy = new cloudfront.ResponseHeadersPolicy(this, 'SecurityHeaders', {
  securityHeadersBehavior: {
    contentTypeOptions: { override: true },
    frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
    referrerPolicy: {
      referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
      override: true
    },
    strictTransportSecurity: {
      accessControlMaxAge: cdk.Duration.days(365),
      includeSubdomains: true,
      override: true,
    },
    xssProtection: { protection: true, modeBlock: true, override: true },
    contentSecurityPolicy: {
      contentSecurityPolicy: "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' https://*.amazonaws.com wss://*.amazonaws.com;",
      override: true,
    },
  },
});

const distribution = new cloudfront.Distribution(this, 'Distribution', {
  defaultBehavior: {
    origin: new origins.S3Origin(frontendBucket),
    responseHeadersPolicy,
  },
});
```

### WAF Protection (Recommended for Production)

**Create Web ACL**:
```bash
aws wafv2 create-web-acl \
  --name rag-chatbot-waf \
  --scope CLOUDFRONT \
  --default-action Allow={} \
  --rules file://waf-rules.json \
  --visibility-config SampledRequestsEnabled=true,CloudWatchMetricsEnabled=true,MetricName=RagChatbotWAF
```

**WAF Rules Configuration** (waf-rules.json):
```json
[
  {
    "Name": "RateLimitRule",
    "Priority": 1,
    "Statement": {
      "RateBasedStatement": {
        "Limit": 2000,
        "AggregateKeyType": "IP"
      }
    },
    "Action": {
      "Block": {}
    },
    "VisibilityConfig": {
      "SampledRequestsEnabled": true,
      "CloudWatchMetricsEnabled": true,
      "MetricName": "RateLimit"
    }
  },
  {
    "Name": "AWSManagedRulesCommonRuleSet",
    "Priority": 2,
    "Statement": {
      "ManagedRuleGroupStatement": {
        "VendorName": "AWS",
        "Name": "AWSManagedRulesCommonRuleSet"
      }
    },
    "OverrideAction": {
      "None": {}
    },
    "VisibilityConfig": {
      "SampledRequestsEnabled": true,
      "CloudWatchMetricsEnabled": true,
      "MetricName": "CommonRuleSet"
    }
  },
  {
    "Name": "AWSManagedRulesKnownBadInputsRuleSet",
    "Priority": 3,
    "Statement": {
      "ManagedRuleGroupStatement": {
        "VendorName": "AWS",
        "Name": "AWSManagedRulesKnownBadInputsRuleSet"
      }
    },
    "OverrideAction": {
      "None": {}
    },
    "VisibilityConfig": {
      "SampledRequestsEnabled": true,
      "CloudWatchMetricsEnabled": true,
      "MetricName": "KnownBadInputs"
    }
  },
  {
    "Name": "BlockSQLInjection",
    "Priority": 4,
    "Statement": {
      "ManagedRuleGroupStatement": {
        "VendorName": "AWS",
        "Name": "AWSManagedRulesSQLiRuleSet"
      }
    },
    "OverrideAction": {
      "None": {}
    },
    "VisibilityConfig": {
      "SampledRequestsEnabled": true,
      "CloudWatchMetricsEnabled": true,
      "MetricName": "SQLInjection"
    }
  }
]
```

**Associate with CloudFront**:
```bash
aws wafv2 associate-web-acl \
  --web-acl-arn arn:aws:wafv2:us-east-1:${Account}:global/webacl/rag-chatbot-waf/... \
  --resource-arn arn:aws:cloudfront::${Account}:distribution/<distribution-id>
```

### VPC Configuration (Optional for Enhanced Security)

**Lambda VPC Configuration**:
```typescript
const vpc = new ec2.Vpc(this, 'ChatbotVpc', {
  maxAzs: 2,
  natGateways: 1,
  subnetConfiguration: [
    {
      cidrMask: 24,
      name: 'Private',
      subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
    },
  ],
});

const lambdaSecurityGroup = new ec2.SecurityGroup(this, 'LambdaSG', {
  vpc,
  description: 'Security group for Lambda functions',
  allowAllOutbound: true,
});

const messageHandler = new lambda.Function(this, 'MessageHandler', {
  vpc,
  vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
  securityGroups: [lambdaSecurityGroup],
  // ... other props
});
```

---

## 4. Application Security

### Input Validation

**Lambda Input Validation**:
```python
import re
from typing import Optional

MAX_QUERY_LENGTH = 5000
MAX_FILE_SIZE = 100 * 1024 * 1024  # 100MB

def validate_query(query: str) -> Optional[str]:
    """Validate user query input."""
    if not query or not isinstance(query, str):
        return "Query must be a non-empty string"

    if len(query) > MAX_QUERY_LENGTH:
        return f"Query exceeds maximum length of {MAX_QUERY_LENGTH} characters"

    # Check for potential injection attempts
    dangerous_patterns = [
        r'<script[^>]*>.*?</script>',  # XSS
        r'javascript:',
        r'on\w+\s*=',  # Event handlers
        r'DROP\s+TABLE',  # SQL injection (paranoid check)
    ]

    for pattern in dangerous_patterns:
        if re.search(pattern, query, re.IGNORECASE):
            return "Query contains potentially dangerous content"

    return None

def sanitize_filename(filename: str) -> str:
    """Sanitize uploaded filename."""
    # Remove path traversal attempts
    filename = os.path.basename(filename)

    # Allow only alphanumeric, dash, underscore, and period
    filename = re.sub(r'[^a-zA-Z0-9._-]', '', filename)

    # Limit length
    if len(filename) > 255:
        name, ext = os.path.splitext(filename)
        filename = name[:255-len(ext)] + ext

    return filename
```

**Lambda Handler with Validation**:
```python
def handler(event, context):
    try:
        body = json.loads(event.get('body', '{}'))
        query = body.get('message', '')

        # Validate input
        error = validate_query(query)
        if error:
            return {
                'statusCode': 400,
                'body': json.dumps({'error': error})
            }

        # Process query...

    except json.JSONDecodeError:
        return {
            'statusCode': 400,
            'body': json.dumps({'error': 'Invalid JSON'})
        }
    except Exception as e:
        # Never expose internal errors to users
        print(f"Internal error: {str(e)}")
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Internal server error'})
        }
```

### Rate Limiting

**API Gateway Throttling**:
```typescript
const restApi = new apigateway.RestApi(this, 'RestApi', {
  deployOptions: {
    throttlingBurstLimit: 100,
    throttlingRateLimit: 50,
  },
});

// Per-method throttling
const upload = restApi.root.addResource('upload');
upload.addMethod('POST', integration, {
  methodOptions: {
    throttle: {
      burstLimit: 10,
      rateLimit: 5,
    },
  },
});
```

**Lambda-based Rate Limiting**:
```python
import time
from collections import defaultdict
from threading import Lock

# Simple in-memory rate limiter (use DynamoDB for distributed)
rate_limits = defaultdict(list)
rate_limit_lock = Lock()

MAX_REQUESTS_PER_MINUTE = 60

def check_rate_limit(user_id: str) -> bool:
    """Check if user has exceeded rate limit."""
    now = time.time()
    minute_ago = now - 60

    with rate_limit_lock:
        # Clean old entries
        rate_limits[user_id] = [
            timestamp for timestamp in rate_limits[user_id]
            if timestamp > minute_ago
        ]

        # Check limit
        if len(rate_limits[user_id]) >= MAX_REQUESTS_PER_MINUTE:
            return False

        # Add current request
        rate_limits[user_id].append(now)
        return True

def handler(event, context):
    user_id = event['requestContext']['authorizer']['userId']

    if not check_rate_limit(user_id):
        return {
            'statusCode': 429,
            'body': json.dumps({'error': 'Rate limit exceeded'})
        }

    # Process request...
```

**DynamoDB-based Rate Limiting** (Distributed):
```python
import time
import boto3

dynamodb = boto3.resource('dynamodb')
rate_limit_table = dynamodb.Table('rag-chatbot-rate-limits')

def check_rate_limit_distributed(user_id: str) -> bool:
    """Distributed rate limiting using DynamoDB."""
    now = int(time.time())
    minute_window = now - (now % 60)

    try:
        response = rate_limit_table.update_item(
            Key={'userId': user_id, 'window': minute_window},
            UpdateExpression='ADD requestCount :inc',
            ExpressionAttributeValues={':inc': 1, ':max': MAX_REQUESTS_PER_MINUTE},
            ConditionExpression='attribute_not_exists(requestCount) OR requestCount < :max',
            ReturnValues='UPDATED_NEW'
        )
        return True
    except dynamodb.meta.client.exceptions.ConditionalCheckFailedException:
        return False
```

### Content Security

**Prompt Injection Protection**:
```python
def detect_prompt_injection(query: str) -> bool:
    """Detect potential prompt injection attempts."""
    injection_patterns = [
        r'ignore\s+(previous|all)\s+instructions?',
        r'you\s+are\s+now',
        r'system:',
        r'<\|im_start\|>',
        r'<\|im_end\|>',
        r'### Human:',
        r'### Assistant:',
    ]

    for pattern in injection_patterns:
        if re.search(pattern, query, re.IGNORECASE):
            return True

    return False

def sanitize_for_llm(query: str) -> str:
    """Sanitize query before sending to LLM."""
    # Remove multiple newlines
    query = re.sub(r'\n{3,}', '\n\n', query)

    # Remove excessive whitespace
    query = ' '.join(query.split())

    # Truncate if needed
    if len(query) > MAX_QUERY_LENGTH:
        query = query[:MAX_QUERY_LENGTH]

    return query
```

**Document Content Filtering**:
```python
def scan_document_for_pii(text: str) -> list:
    """Scan document for PII (basic implementation)."""
    patterns = {
        'ssn': r'\b\d{3}-\d{2}-\d{4}\b',
        'email': r'\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z|a-z]{2,}\b',
        'phone': r'\b\d{3}[-.]?\d{3}[-.]?\d{4}\b',
        'credit_card': r'\b\d{4}[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{4}\b',
    }

    found_pii = []
    for pii_type, pattern in patterns.items():
        matches = re.findall(pattern, text)
        if matches:
            found_pii.append({'type': pii_type, 'count': len(matches)})

    return found_pii
```

---

## 5. Monitoring & Audit Logging

### CloudTrail Configuration

**Enable CloudTrail for All Services**:
```bash
aws cloudtrail create-trail \
  --name rag-chatbot-audit-trail \
  --s3-bucket-name rag-chatbot-cloudtrail-logs \
  --include-global-service-events \
  --is-multi-region-trail \
  --enable-log-file-validation

aws cloudtrail start-logging --name rag-chatbot-audit-trail

# Create event selector for data events
aws cloudtrail put-event-selectors \
  --trail-name rag-chatbot-audit-trail \
  --event-selectors file://event-selectors.json
```

**event-selectors.json**:
```json
[
  {
    "ReadWriteType": "All",
    "IncludeManagementEvents": true,
    "DataResources": [
      {
        "Type": "AWS::S3::Object",
        "Values": ["arn:aws:s3:::rag-chatbot-docs-${Account}/*"]
      },
      {
        "Type": "AWS::DynamoDB::Table",
        "Values": ["arn:aws:dynamodb:${Region}:${Account}:table/rag-chatbot-*"]
      },
      {
        "Type": "AWS::Lambda::Function",
        "Values": ["arn:aws:lambda:${Region}:${Account}:function:rag-chatbot-*"]
      }
    ]
  }
]
```

### CloudWatch Logs Insights Queries

**Failed Authentication Attempts**:
```
fields @timestamp, @message
| filter @message like /Unauthorized/ or @message like /Invalid token/
| stats count() by bin(5m)
```

**High Error Rate**:
```
fields @timestamp, @message
| filter @type = "ERROR"
| stats count() as error_count by bin(5m)
| filter error_count > 10
```

**Suspicious Activity**:
```
fields @timestamp, userIdentity.principalId, eventName, sourceIPAddress
| filter eventName like /Delete/ or eventName like /Put/ or eventName like /Update/
| stats count() by sourceIPAddress, eventName
```

### GuardDuty Integration

**Enable GuardDuty**:
```bash
aws guardduty create-detector \
  --enable \
  --finding-publishing-frequency FIFTEEN_MINUTES
```

**Create SNS Topic for Alerts**:
```bash
aws sns create-topic --name rag-chatbot-security-alerts

aws sns subscribe \
  --topic-arn arn:aws:sns:${Region}:${Account}:rag-chatbot-security-alerts \
  --protocol email \
  --notification-endpoint security@yourdomain.com
```

**EventBridge Rule for GuardDuty Findings**:
```bash
aws events put-rule \
  --name rag-chatbot-guardduty-alerts \
  --event-pattern '{
    "source": ["aws.guardduty"],
    "detail-type": ["GuardDuty Finding"],
    "detail": {
      "severity": [7, 8, 9]
    }
  }'

aws events put-targets \
  --rule rag-chatbot-guardduty-alerts \
  --targets "Id"="1","Arn"="arn:aws:sns:${Region}:${Account}:rag-chatbot-security-alerts"
```

### Security Hub

**Enable Security Hub**:
```bash
aws securityhub enable-security-hub

# Enable standards
aws securityhub batch-enable-standards \
  --standards-subscription-requests StandardsArn=arn:aws:securityhub:${Region}::standards/aws-foundational-security-best-practices/v/1.0.0
```

---

## 6. Incident Response

### Security Incident Playbook

**1. Suspected Account Compromise**:
```bash
# Immediate actions
# 1. Disable user
aws cognito-idp admin-disable-user \
  --user-pool-id <pool-id> \
  --username <username>

# 2. Revoke tokens
aws cognito-idp admin-user-global-sign-out \
  --user-pool-id <pool-id> \
  --username <username>

# 3. Review CloudTrail logs
aws cloudtrail lookup-events \
  --lookup-attributes AttributeKey=Username,AttributeValue=<username> \
  --start-time $(date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%S) \
  --max-results 50

# 4. Check for unauthorized resources
aws resourcegroupstaggingapi get-resources \
  --tag-filters Key=CreatedBy,Values=<username>
```

**2. Data Breach**:
```bash
# 1. Enable S3 Object Lock (prevents deletion)
aws s3api put-object-lock-configuration \
  --bucket rag-chatbot-docs-${Account} \
  --object-lock-configuration '{
    "ObjectLockEnabled": "Enabled",
    "Rule": {
      "DefaultRetention": {
        "Mode": "GOVERNANCE",
        "Days": 30
      }
    }
  }'

# 2. Create forensic backup
aws s3 sync \
  s3://rag-chatbot-docs-${Account} \
  s3://rag-chatbot-forensics-backup-$(date +%Y%m%d) \
  --storage-class GLACIER_IR

# 3. Review access logs
aws s3api get-bucket-logging \
  --bucket rag-chatbot-docs-${Account}
```

**3. DDoS Attack**:
```bash
# 1. Enable Shield Advanced (if not already)
aws shield subscribe --subscription

# 2. Request DDoS Response Team (DRT) assistance
aws shield describe-subscription

# 3. Review WAF metrics
aws cloudwatch get-metric-statistics \
  --namespace AWS/WAFV2 \
  --metric-name BlockedRequests \
  --dimensions Name=Rule,Value=RateLimitRule \
  --start-time $(date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%S) \
  --end-time $(date -u +%Y-%m-%dT%H:%M:%S) \
  --period 300 \
  --statistics Sum
```

### Automated Incident Response

**Lambda Function for Automated Response**:
```python
import boto3
import json

sns = boto3.client('sns')
cognito = boto3.client('cognito-idp')
iam = boto3.client('iam')

def handler(event, context):
    """Automated response to security findings."""
    finding = event['detail']['findings'][0]
    severity = finding['Severity']['Label']
    resource = finding['Resources'][0]['Id']

    if severity == 'CRITICAL':
        # Take immediate action
        if 'cognito' in resource:
            # Disable compromised user
            user_pool_id, username = parse_cognito_resource(resource)
            cognito.admin_disable_user(
                UserPoolId=user_pool_id,
                Username=username
            )

        elif 'iam' in resource:
            # Disable compromised IAM user
            username = parse_iam_resource(resource)
            iam.put_user_policy(
                UserName=username,
                PolicyName='DenyAll',
                PolicyDocument=json.dumps({
                    'Version': '2012-10-17',
                    'Statement': [{
                        'Effect': 'Deny',
                        'Action': '*',
                        'Resource': '*'
                    }]
                })
            )

        # Send alert
        sns.publish(
            TopicArn=os.environ['SNS_TOPIC_ARN'],
            Subject='CRITICAL SECURITY ALERT',
            Message=f'Automated response triggered for: {finding["Title"]}'
        )
```

---

## 7. Compliance

### GDPR Compliance

**Data Deletion**:
```python
def delete_user_data(user_id: str):
    """Delete all user data for GDPR compliance."""
    # Delete from DynamoDB
    chat_history_table.delete_item(Key={'userId': user_id})

    # Delete from S3
    s3 = boto3.resource('s3')
    bucket = s3.Bucket('rag-chatbot-docs-${Account}')
    bucket.objects.filter(Prefix=f'uploads/{user_id}/').delete()

    # Delete from OpenSearch
    opensearch_client.delete_by_query(
        index=INDEX_NAME,
        body={'query': {'match': {'userId': user_id}}}
    )

    # Delete Cognito user
    cognito.admin_delete_user(
        UserPoolId=USER_POOL_ID,
        Username=user_id
    )
```

### HIPAA Compliance (if handling PHI)

**Additional Requirements**:
1. Enable AWS BAA (Business Associate Agreement)
2. Use KMS customer-managed keys
3. Enable comprehensive audit logging
4. Implement access controls
5. Enable CloudTrail log file integrity validation

**PHI Detection and Redaction**:
```python
import boto3

comprehend = boto3.client('comprehendmedical')

def detect_phi(text: str) -> dict:
    """Detect Protected Health Information."""
    response = comprehend.detect_phi_entities(Text=text)
    return response['Entities']

def redact_phi(text: str) -> str:
    """Redact PHI from text."""
    entities = detect_phi(text)

    # Sort by position (reverse) to maintain indices
    entities.sort(key=lambda x: x['BeginOffset'], reverse=True)

    for entity in entities:
        start = entity['BeginOffset']
        end = entity['EndOffset']
        text = text[:start] + '[REDACTED]' + text[end:]

    return text
```

---

## Security Checklist

- [ ] Cognito MFA enabled
- [ ] Strong password policy configured
- [ ] JWT token validation implemented
- [ ] IAM roles follow least privilege
- [ ] S3 buckets block public access
- [ ] S3 encryption at rest enabled
- [ ] DynamoDB encryption enabled
- [ ] All traffic uses TLS 1.2+
- [ ] CloudFront security headers configured
- [ ] WAF rules implemented
- [ ] Input validation on all Lambda functions
- [ ] Rate limiting configured
- [ ] CloudTrail enabled and logging
- [ ] CloudWatch alarms configured
- [ ] GuardDuty enabled
- [ ] Security Hub enabled
- [ ] Incident response plan documented
- [ ] Regular security audits scheduled
- [ ] Backup and recovery tested
- [ ] Compliance requirements documented

---

## Regular Security Tasks

### Daily
- Review CloudWatch alarms
- Check GuardDuty findings
- Monitor rate limiting metrics

### Weekly
- Review Security Hub findings
- Analyze CloudTrail logs for anomalies
- Review access patterns

### Monthly
- Rotate access keys
- Review IAM permissions
- Update dependencies
- Security patch review
- Penetration testing

### Quarterly
- Full security audit
- Disaster recovery drill
- Update incident response playbook
- Review and update WAF rules
- Compliance audit

---

## Resources

- [AWS Security Best Practices](https://docs.aws.amazon.com/security/)
- [OWASP Top 10](https://owasp.org/www-project-top-ten/)
- [AWS Well-Architected Security Pillar](https://docs.aws.amazon.com/wellarchitected/latest/security-pillar/welcome.html)
- [CIS AWS Foundations Benchmark](https://www.cisecurity.org/benchmark/amazon_web_services)