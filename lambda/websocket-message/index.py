import json
import os
import boto3
import hashlib
from datetime import datetime, timedelta
from typing import List, Dict
from opensearchpy import OpenSearch, RequestsHttpConnection
from requests_aws4auth import AWS4Auth

# Environment variables
CONNECTIONS_TABLE = os.environ['CONNECTIONS_TABLE']
OPENSEARCH_ENDPOINT = os.environ['OPENSEARCH_ENDPOINT']
CHAT_HISTORY_TABLE = os.environ['CHAT_HISTORY_TABLE']
RESPONSE_CACHE_TABLE = os.environ['RESPONSE_CACHE_TABLE']
BEDROCK_REGION = os.environ['BEDROCK_REGION']
CLAUDE_MODEL = os.environ['CLAUDE_MODEL']
EMBEDDING_MODEL = os.environ['EMBEDDING_MODEL']
MAX_TOKENS = int(os.environ.get('MAX_TOKENS', 2048))
TEMPERATURE = float(os.environ.get('TEMPERATURE', 0.7))
TOP_K_RESULTS = int(os.environ.get('TOP_K_RESULTS', 5))

# AWS clients
dynamodb = boto3.resource('dynamodb')
bedrock_client = boto3.client('bedrock-runtime', region_name=BEDROCK_REGION)
apigateway_client = boto3.client('apigatewaymanagementapi')

connections_table = dynamodb.Table(CONNECTIONS_TABLE)
chat_history_table = dynamodb.Table(CHAT_HISTORY_TABLE)
response_cache_table = dynamodb.Table(RESPONSE_CACHE_TABLE)

# OpenSearch client
credentials = boto3.Session().get_credentials()
awsauth = AWS4Auth(
    credentials.access_key,
    credentials.secret_key,
    BEDROCK_REGION,
    'aoss',
    session_token=credentials.token
)

opensearch_client = OpenSearch(
    hosts=[{'host': OPENSEARCH_ENDPOINT.replace('https://', ''), 'port': 443}],
    http_auth=awsauth,
    use_ssl=True,
    verify_certs=True,
    connection_class=RequestsHttpConnection,
    timeout=30
)

INDEX_NAME = 'documents'


def generate_embedding(text: str) -> List[float]:
    """Generate embedding using Amazon Titan."""
    body = json.dumps({"inputText": text})

    response = bedrock_client.invoke_model(
        modelId=EMBEDDING_MODEL,
        body=body,
        contentType='application/json',
        accept='application/json'
    )

    response_body = json.loads(response['body'].read())
    return response_body['embedding']


def search_similar_documents(query: str, k: int = TOP_K_RESULTS) -> List[Dict]:
    """Search for similar documents using vector similarity."""
    query_embedding = generate_embedding(query)

    search_query = {
        'size': k,
        'query': {
            'knn': {
                'embedding': {
                    'vector': query_embedding,
                    'k': k
                }
            }
        },
        '_source': ['text', 'metadata', 'document_id']
    }

    response = opensearch_client.search(
        index=INDEX_NAME,
        body=search_query
    )

    results = []
    for hit in response['hits']['hits']:
        results.append({
            'text': hit['_source']['text'],
            'score': hit['_score'],
            'metadata': hit['_source'].get('metadata', {}),
            'document_id': hit['_source']['document_id']
        })

    return results


def get_chat_history(user_id: str, session_id: str, limit: int = 10) -> List[Dict]:
    """Retrieve recent chat history for context."""
    response = chat_history_table.query(
        IndexName='sessionId-index',
        KeyConditionExpression='sessionId = :sid',
        ExpressionAttributeValues={':sid': session_id},
        ScanIndexForward=False,
        Limit=limit
    )

    messages = []
    for item in reversed(response.get('Items', [])):
        messages.append({
            'role': item['role'],
            'content': item['content']
        })

    return messages


def check_cache(query_hash: str) -> Dict:
    """Check if response exists in cache."""
    try:
        response = response_cache_table.get_item(
            Key={'queryHash': query_hash}
        )
        item = response.get('Item')
        if item and item.get('ttl', 0) > datetime.utcnow().timestamp():
            return item
    except Exception:
        pass
    return None


def store_in_cache(query_hash: str, response: str, ttl_hours: int = 24):
    """Store response in cache."""
    try:
        response_cache_table.put_item(
            Item={
                'queryHash': query_hash,
                'response': response,
                'ttl': int((datetime.utcnow() + timedelta(hours=ttl_hours)).timestamp())
            }
        )
    except Exception as e:
        print(f"Cache storage error: {e}")


def generate_claude_response(query: str, context_docs: List[Dict], chat_history: List[Dict]) -> str:
    """Generate response using Claude 3 Sonnet."""
    # Build context from retrieved documents
    context = "\n\n".join([
        f"Document {i+1} (relevance: {doc['score']:.3f}):\n{doc['text']}"
        for i, doc in enumerate(context_docs)
    ])

    # Build conversation history
    messages = chat_history.copy()

    # Add current query with context
    user_message = f"""Based on the following context documents, please answer the question.

Context Documents:
{context}

Question: {query}

Please provide a comprehensive answer based on the context provided. If the context doesn't contain enough information to answer the question, please say so."""

    messages.append({
        'role': 'user',
        'content': user_message
    })

    # Call Claude via Bedrock
    body = json.dumps({
        'anthropic_version': 'bedrock-2023-05-31',
        'max_tokens': MAX_TOKENS,
        'temperature': TEMPERATURE,
        'messages': messages
    })

    response = bedrock_client.invoke_model(
        modelId=CLAUDE_MODEL,
        body=body,
        contentType='application/json',
        accept='application/json'
    )

    response_body = json.loads(response['body'].read())
    return response_body['content'][0]['text']


def save_chat_message(user_id: str, session_id: str, role: str, content: str):
    """Save chat message to history."""
    chat_history_table.put_item(
        Item={
            'userId': user_id,
            'sessionId': session_id,
            'timestamp': int(datetime.utcnow().timestamp() * 1000),
            'role': role,
            'content': content
        }
    )


def send_message(connection_id: str, endpoint: str, message: Dict):
    """Send message to WebSocket client."""
    apigateway_client = boto3.client(
        'apigatewaymanagementapi',
        endpoint_url=endpoint
    )

    try:
        apigateway_client.post_to_connection(
            ConnectionId=connection_id,
            Data=json.dumps(message).encode('utf-8')
        )
    except apigateway_client.exceptions.GoneException:
        # Connection no longer exists, remove from table
        connections_table.delete_item(Key={'connectionId': connection_id})


def handler(event, context):
    """Lambda handler for WebSocket messages."""
    try:
        connection_id = event['requestContext']['connectionId']
        domain_name = event['requestContext']['domainName']
        stage = event['requestContext']['stage']
        endpoint = f"https://{domain_name}/{stage}"

        # Parse message
        body = json.loads(event.get('body', '{}'))
        action = body.get('action')

        if action == 'sendMessage':
            query = body.get('message', '')
            user_id = body.get('userId', 'anonymous')
            session_id = body.get('sessionId', 'default')

            if not query:
                return {'statusCode': 400, 'body': 'Message is required'}

            # Send acknowledgment
            send_message(connection_id, endpoint, {
                'type': 'status',
                'message': 'Processing your query...'
            })

            # Check cache
            query_hash = hashlib.sha256(query.encode()).hexdigest()
            cached_response = check_cache(query_hash)

            if cached_response:
                response_text = cached_response['response']
                send_message(connection_id, endpoint, {
                    'type': 'message',
                    'message': response_text,
                    'cached': True
                })
            else:
                # Search for relevant documents
                send_message(connection_id, endpoint, {
                    'type': 'status',
                    'message': 'Searching knowledge base...'
                })

                similar_docs = search_similar_documents(query)

                # Get chat history
                chat_history = get_chat_history(user_id, session_id)

                # Generate response
                send_message(connection_id, endpoint, {
                    'type': 'status',
                    'message': 'Generating response...'
                })

                response_text = generate_claude_response(query, similar_docs, chat_history)

                # Store in cache
                store_in_cache(query_hash, response_text)

                # Send response
                send_message(connection_id, endpoint, {
                    'type': 'message',
                    'message': response_text,
                    'cached': False,
                    'sources': [
                        {
                            'document_id': doc['document_id'],
                            'score': doc['score'],
                            'metadata': doc['metadata']
                        }
                        for doc in similar_docs
                    ]
                })

            # Save messages to history
            save_chat_message(user_id, session_id, 'user', query)
            save_chat_message(user_id, session_id, 'assistant', response_text)

            return {'statusCode': 200, 'body': 'Message processed'}

        else:
            return {'statusCode': 400, 'body': 'Unknown action'}

    except Exception as e:
        print(f"Error: {str(e)}")
        try:
            send_message(connection_id, endpoint, {
                'type': 'error',
                'message': 'An error occurred processing your request'
            })
        except:
            pass
        return {'statusCode': 500, 'body': str(e)}