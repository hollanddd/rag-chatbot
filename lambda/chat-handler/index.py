import json
import os
import boto3
import hashlib
from datetime import datetime
from typing import List, Dict, Optional
from opensearchpy import OpenSearch, RequestsHttpConnection
from requests_aws4auth import AWS4Auth

# Environment variables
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
    body = json.dumps({'inputText': text})

    response = bedrock_client.invoke_model(
        modelId=EMBEDDING_MODEL,
        body=body,
        contentType='application/json',
        accept='application/json'
    )

    response_body = json.loads(response['body'].read())
    return response_body['embedding']


def search_documents(query: str, k: int = TOP_K_RESULTS) -> List[Dict]:
    """Search for relevant documents using vector similarity."""
    query_embedding = generate_embedding(query)

    search_body = {
        'size': k,
        'query': {
            'knn': {
                'embedding': {
                    'vector': query_embedding,
                    'k': k
                }
            }
        },
        '_source': ['text', 'metadata', 'chunk_index']
    }

    response = opensearch_client.search(
        index=INDEX_NAME,
        body=search_body
    )

    results = []
    for hit in response['hits']['hits']:
        results.append({
            'text': hit['_source']['text'],
            'score': hit['_score'],
            'metadata': hit['_source'].get('metadata', {}),
            'chunk_index': hit['_source'].get('chunk_index', 0)
        })

    return results


def get_chat_history(user_id: str, session_id: str, limit: int = 10) -> List[Dict]:
    """Retrieve recent chat history for context."""
    try:
        response = chat_history_table.query(
            IndexName='sessionId-index',
            KeyConditionExpression='sessionId = :sid',
            ExpressionAttributeValues={':sid': session_id},
            ScanIndexForward=False,
            Limit=limit
        )

        items = response.get('Items', [])
        items.reverse()  # Chronological order
        return items
    except Exception as e:
        print(f"Error retrieving chat history: {str(e)}")
        return []


def check_cache(query_hash: str) -> Optional[str]:
    """Check if response is cached."""
    try:
        response = response_cache_table.get_item(Key={'queryHash': query_hash})
        item = response.get('Item')

        if item and item.get('ttl', 0) > int(datetime.utcnow().timestamp()):
            return item.get('response')

        return None
    except Exception as e:
        print(f"Error checking cache: {str(e)}")
        return None


def cache_response(query_hash: str, response: str, ttl_hours: int = 24):
    """Cache the response."""
    try:
        ttl = int(datetime.utcnow().timestamp()) + (ttl_hours * 3600)
        response_cache_table.put_item(
            Item={
                'queryHash': query_hash,
                'response': response,
                'ttl': ttl,
                'cachedAt': datetime.utcnow().isoformat()
            }
        )
    except Exception as e:
        print(f"Error caching response: {str(e)}")


def save_chat_history(user_id: str, session_id: str, role: str, message: str):
    """Save message to chat history."""
    try:
        timestamp = int(datetime.utcnow().timestamp() * 1000)
        chat_history_table.put_item(
            Item={
                'userId': user_id,
                'sessionId': session_id,
                'timestamp': timestamp,
                'role': role,
                'message': message,
                'createdAt': datetime.utcnow().isoformat()
            }
        )
    except Exception as e:
        print(f"Error saving chat history: {str(e)}")


def generate_response(query: str, context: List[Dict], history: List[Dict]) -> str:
    """Generate response using Claude."""
    # Build context from retrieved documents
    context_text = "\n\n".join([
        f"[Document {i+1}] (Score: {doc['score']:.3f})\n{doc['text']}"
        for i, doc in enumerate(context)
    ])

    # Build conversation history
    conversation = ""
    for msg in history[-6:]:  # Last 3 exchanges
        role = msg['role']
        content = msg['message']
        conversation += f"\n{role.capitalize()}: {content}\n"

    # Create prompt
    prompt = f"""You are a helpful AI assistant. Use the following context from documents to answer the user's question.
If the context doesn't contain relevant information, say so and provide a general response.

Context from documents:
{context_text}

Previous conversation:
{conversation}

Current question: {query}

Please provide a helpful, accurate response based on the context and conversation history."""

    # Call Claude
    body = json.dumps({
        'anthropic_version': 'bedrock-2023-05-31',
        'max_tokens': MAX_TOKENS,
        'temperature': TEMPERATURE,
        'messages': [
            {
                'role': 'user',
                'content': prompt
            }
        ]
    })

    response = bedrock_client.invoke_model(
        modelId=CLAUDE_MODEL,
        body=body,
        contentType='application/json',
        accept='application/json'
    )

    response_body = json.loads(response['body'].read())
    return response_body['content'][0]['text']


def handler(event, context):
    """Lambda handler for chat requests."""
    try:
        # Parse request
        body = json.loads(event.get('body', '{}'))
        query = body.get('query', '').strip()
        user_id = body.get('userId')
        session_id = body.get('sessionId')

        if not query or not user_id or not session_id:
            return {
                'statusCode': 400,
                'headers': {
                    'Content-Type': 'application/json',
                    'Access-Control-Allow-Origin': '*'
                },
                'body': json.dumps({'error': 'Missing required fields: query, userId, sessionId'})
            }

        print(f"Processing query for user {user_id}, session {session_id}")

        # Check cache
        query_hash = hashlib.sha256(f"{query}:{session_id}".encode()).hexdigest()
        cached_response = check_cache(query_hash)

        if cached_response:
            print("Returning cached response")
            return {
                'statusCode': 200,
                'headers': {
                    'Content-Type': 'application/json',
                    'Access-Control-Allow-Origin': '*'
                },
                'body': json.dumps({
                    'response': cached_response,
                    'cached': True
                })
            }

        # Save user query to history
        save_chat_history(user_id, session_id, 'user', query)

        # Get chat history
        history = get_chat_history(user_id, session_id)

        # Search for relevant documents
        relevant_docs = search_documents(query)
        print(f"Found {len(relevant_docs)} relevant documents")

        # Generate response
        response_text = generate_response(query, relevant_docs, history)

        # Save assistant response to history
        save_chat_history(user_id, session_id, 'assistant', response_text)

        # Cache response
        cache_response(query_hash, response_text)

        return {
            'statusCode': 200,
            'headers': {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*'
            },
            'body': json.dumps({
                'response': response_text,
                'cached': False,
                'sources': [
                    {
                        'text': doc['text'][:200] + '...',
                        'score': doc['score']
                    }
                    for doc in relevant_docs[:3]
                ]
            })
        }

    except Exception as e:
        print(f"Error handling chat request: {str(e)}")
        return {
            'statusCode': 500,
            'headers': {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*'
            },
            'body': json.dumps({'error': 'Internal server error'})
        }