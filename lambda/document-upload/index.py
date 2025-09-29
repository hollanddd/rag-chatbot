import json
import os
import boto3
from botocore.config import Config
import uuid
from datetime import datetime, timedelta

DOCUMENTS_BUCKET = os.environ['DOCUMENTS_BUCKET']
DOCUMENTS_TABLE = os.environ['DOCUMENTS_TABLE']

s3_client = boto3.client('s3', config=Config(signature_version='s3v4'))
dynamodb = boto3.resource('dynamodb')
documents_table = dynamodb.Table(DOCUMENTS_TABLE)


def handler(event, context):
    """Lambda handler for document upload requests."""
    try:
        # Parse request body
        body = json.loads(event.get('body', '{}'))
        file_name = body.get('fileName')
        file_size = body.get('fileSize', 0)
        content_type = body.get('contentType', 'application/pdf')

        if not file_name:
            return {
                'statusCode': 400,
                'body': json.dumps({'error': 'fileName is required'})
            }

        # Validate file type
        if not file_name.lower().endswith('.pdf'):
            return {
                'statusCode': 400,
                'body': json.dumps({'error': 'Only PDF files are supported'})
            }

        # Validate file size (max 100MB)
        max_file_size = 100 * 1024 * 1024  # 100MB
        if file_size > max_file_size:
            return {
                'statusCode': 400,
                'body': json.dumps({'error': f'File size exceeds maximum of {max_file_size} bytes'})
            }

        # Get user info from authorizer
        user_id = event['requestContext']['authorizer']['claims']['sub']
        username = event['requestContext']['authorizer']['claims'].get('cognito:username', user_id)

        # Generate unique document ID and S3 key
        document_id = str(uuid.uuid4())
        s3_key = f"uploads/{user_id}/{document_id}/{file_name}"

        # Generate presigned URL for upload
        # Note: We don't include ContentType in presigned URL params to avoid signature mismatch
        presigned_url = s3_client.generate_presigned_url(
            'put_object',
            Params={
                'Bucket': DOCUMENTS_BUCKET,
                'Key': s3_key
            },
            ExpiresIn=3600  # URL expires in 1 hour
        )

        # Store initial metadata
        documents_table.put_item(
            Item={
                'documentId': document_id,
                'fileName': file_name,
                'fileSize': file_size,
                'userId': user_id,
                'username': username,
                's3Key': s3_key,
                'uploadedAt': datetime.utcnow().isoformat(),
                'status': 'pending'
            }
        )

        return {
            'statusCode': 200,
            'headers': {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Headers': 'Content-Type,Authorization',
                'Access-Control-Allow-Methods': 'POST,OPTIONS'
            },
            'body': json.dumps({
                'documentId': document_id,
                'uploadUrl': presigned_url,
                's3Key': s3_key
            })
        }

    except Exception as e:
        print(f"Upload error: {str(e)}")
        return {
            'statusCode': 500,
            'headers': {
                'Access-Control-Allow-Origin': '*'
            },
            'body': json.dumps({'error': str(e)})
        }
