import json
import os
import boto3
import hashlib
from datetime import datetime
from typing import List, Dict
from urllib.parse import unquote_plus
import PyPDF2
from io import BytesIO
from opensearchpy import OpenSearch, RequestsHttpConnection
from requests_aws4auth import AWS4Auth

# Environment variables
OPENSEARCH_ENDPOINT = os.environ['OPENSEARCH_ENDPOINT']
DOCUMENTS_TABLE = os.environ['DOCUMENTS_TABLE']
BEDROCK_REGION = os.environ['BEDROCK_REGION']
EMBEDDING_MODEL = os.environ['EMBEDDING_MODEL']
CHUNK_SIZE = int(os.environ.get('CHUNK_SIZE', 512))
CHUNK_OVERLAP = int(os.environ.get('CHUNK_OVERLAP', 50))

# AWS clients
s3_client = boto3.client('s3')
dynamodb = boto3.resource('dynamodb')
bedrock_client = boto3.client('bedrock-runtime', region_name=BEDROCK_REGION)
documents_table = dynamodb.Table(DOCUMENTS_TABLE)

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


def extract_text_from_pdf(pdf_bytes: bytes) -> str:
    """Extract text from PDF bytes."""
    pdf_file = BytesIO(pdf_bytes)
    pdf_reader = PyPDF2.PdfReader(pdf_file)

    text = []
    for page in pdf_reader.pages:
        text.append(page.extract_text())

    return '\n'.join(text)


def chunk_text(text: str, chunk_size: int = CHUNK_SIZE, overlap: int = CHUNK_OVERLAP) -> List[str]:
    """Split text into overlapping chunks."""
    words = text.split()
    chunks = []

    for i in range(0, len(words), chunk_size - overlap):
        chunk = ' '.join(words[i:i + chunk_size])
        if chunk:
            chunks.append(chunk)

    return chunks


def generate_embedding(text: str) -> List[float]:
    """Generate embedding using Amazon Titan."""
    body = json.dumps({
        "inputText": text
    })

    response = bedrock_client.invoke_model(
        modelId=EMBEDDING_MODEL,
        body=body,
        contentType='application/json',
        accept='application/json'
    )

    response_body = json.loads(response['body'].read())
    return response_body['embedding']


def create_index_if_not_exists():
    """Create OpenSearch index with vector mapping if it doesn't exist."""
    if not opensearch_client.indices.exists(index=INDEX_NAME):
        index_body = {
            'settings': {
                'index': {
                    'number_of_shards': 2,
                    'number_of_replicas': 1,
                    'knn': True,
                    'knn.algo_param.ef_search': 512
                }
            },
            'mappings': {
                'properties': {
                    'document_id': {'type': 'keyword'},
                    'chunk_id': {'type': 'keyword'},
                    'chunk_index': {'type': 'integer'},
                    'text': {'type': 'text'},
                    'embedding': {
                        'type': 'knn_vector',
                        'dimension': 1536,
                        'method': {
                            'name': 'hnsw',
                            'space_type': 'cosinesimil',
                            'engine': 'nmslib',
                            'parameters': {
                                'ef_construction': 512,
                                'm': 16
                            }
                        }
                    },
                    'metadata': {'type': 'object'},
                    'created_at': {'type': 'date'}
                }
            }
        }
        opensearch_client.indices.create(index=INDEX_NAME, body=index_body)


def store_chunks_in_opensearch(document_id: str, chunks: List[str], metadata: Dict):
    """Store document chunks and embeddings in OpenSearch."""
    create_index_if_not_exists()

    for idx, chunk in enumerate(chunks):
        # Generate embedding
        embedding = generate_embedding(chunk)

        # Create chunk ID
        chunk_id = hashlib.sha256(f"{document_id}_{idx}".encode()).hexdigest()

        # Index document
        doc = {
            'document_id': document_id,
            'chunk_id': chunk_id,
            'chunk_index': idx,
            'text': chunk,
            'embedding': embedding,
            'metadata': metadata,
            'created_at': datetime.utcnow().isoformat()
        }

        opensearch_client.index(
            index=INDEX_NAME,
            id=chunk_id,
            body=doc,
            refresh=True
        )


def store_metadata_in_dynamodb(document_id: str, metadata: Dict):
    """Store document metadata in DynamoDB."""
    documents_table.put_item(
        Item={
            'documentId': document_id,
            'fileName': metadata['file_name'],
            'fileSize': metadata['file_size'],
            'uploadedAt': metadata['uploaded_at'],
            'processedAt': datetime.utcnow().isoformat(),
            'chunkCount': metadata['chunk_count'],
            'status': 'processed'
        }
    )


def handler(event, context):
    """Lambda handler for processing uploaded PDFs."""
    try:
        # Get S3 event details
        record = event['Records'][0]
        bucket = record['s3']['bucket']['name']
        key = unquote_plus(record['s3']['object']['key'])
        file_size = record['s3']['object']['size']

        print(f"Processing document: {key} from bucket: {bucket}")

        # Download PDF from S3
        response = s3_client.get_object(Bucket=bucket, Key=key)
        pdf_bytes = response['Body'].read()

        # Extract text
        text = extract_text_from_pdf(pdf_bytes)
        print(f"Extracted {len(text)} characters")

        # Chunk text
        chunks = chunk_text(text)
        print(f"Created {len(chunks)} chunks")

        # Generate document ID
        document_id = hashlib.sha256(key.encode()).hexdigest()

        # Prepare metadata
        metadata = {
            'file_name': key.split('/')[-1],
            'file_size': file_size,
            'bucket': bucket,
            'key': key,
            'uploaded_at': record['eventTime'],
            'chunk_count': len(chunks)
        }

        # Store in OpenSearch
        store_chunks_in_opensearch(document_id, chunks, metadata)
        print(f"Stored {len(chunks)} chunks in OpenSearch")

        # Store metadata in DynamoDB
        store_metadata_in_dynamodb(document_id, metadata)
        print(f"Stored metadata in DynamoDB")

        return {
            'statusCode': 200,
            'body': json.dumps({
                'message': 'Document processed successfully',
                'document_id': document_id,
                'chunks': len(chunks)
            })
        }

    except Exception as e:
        print(f"Error processing document: {str(e)}")
        raise