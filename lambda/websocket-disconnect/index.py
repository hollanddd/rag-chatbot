import json
import os
import boto3

CONNECTIONS_TABLE = os.environ['CONNECTIONS_TABLE']

dynamodb = boto3.resource('dynamodb')
connections_table = dynamodb.Table(CONNECTIONS_TABLE)


def handler(event, context):
    """Lambda handler for WebSocket disconnections."""
    try:
        connection_id = event['requestContext']['connectionId']

        # Remove connection
        connections_table.delete_item(
            Key={'connectionId': connection_id}
        )

        return {'statusCode': 200, 'body': 'Disconnected'}

    except Exception as e:
        print(f"Disconnection error: {str(e)}")
        return {'statusCode': 500, 'body': str(e)}