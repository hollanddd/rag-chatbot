import json
import os
import boto3
from datetime import datetime, timedelta

CONNECTIONS_TABLE = os.environ['CONNECTIONS_TABLE']

dynamodb = boto3.resource('dynamodb')
connections_table = dynamodb.Table(CONNECTIONS_TABLE)


def handler(event, context):
    """Lambda handler for WebSocket connections."""
    try:
        connection_id = event['requestContext']['connectionId']
        user_id = event['requestContext']['authorizer'].get('userId', 'anonymous')

        # Store connection
        ttl = int((datetime.utcnow() + timedelta(hours=2)).timestamp())
        connections_table.put_item(
            Item={
                'connectionId': connection_id,
                'userId': user_id,
                'connectedAt': datetime.utcnow().isoformat(),
                'ttl': ttl
            }
        )

        return {'statusCode': 200, 'body': 'Connected'}

    except Exception as e:
        print(f"Connection error: {str(e)}")
        return {'statusCode': 500, 'body': str(e)}