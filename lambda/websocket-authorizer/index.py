import json
import os
import boto3
import jwt
from jwt import PyJWKClient

USER_POOL_ID = os.environ['USER_POOL_ID']
CLIENT_ID = os.environ['CLIENT_ID']
REGION = os.environ.get('AWS_REGION', 'us-east-1')

# Construct JWKS URL
JWKS_URL = f'https://cognito-idp.{REGION}.amazonaws.com/{USER_POOL_ID}/.well-known/jwks.json'


def handler(event, context):
    """Lambda authorizer for WebSocket connections."""
    try:
        # Get token from query string
        token = event['queryStringParameters'].get('token')

        if not token:
            raise Exception('Unauthorized: No token provided')

        # Verify JWT token
        jwks_client = PyJWKClient(JWKS_URL)
        signing_key = jwks_client.get_signing_key_from_jwt(token)

        decoded_token = jwt.decode(
            token,
            signing_key.key,
            algorithms=['RS256'],
            audience=CLIENT_ID,
            options={'verify_exp': True}
        )

        user_id = decoded_token.get('sub')
        username = decoded_token.get('cognito:username', user_id)

        # Generate policy
        policy = {
            'principalId': user_id,
            'policyDocument': {
                'Version': '2012-10-17',
                'Statement': [
                    {
                        'Action': 'execute-api:Invoke',
                        'Effect': 'Allow',
                        'Resource': event['methodArn']
                    }
                ]
            },
            'context': {
                'userId': user_id,
                'username': username
            }
        }

        return policy

    except jwt.ExpiredSignatureError:
        raise Exception('Unauthorized: Token expired')
    except jwt.InvalidTokenError:
        raise Exception('Unauthorized: Invalid token')
    except Exception as e:
        print(f"Authorization error: {str(e)}")
        raise Exception('Unauthorized')