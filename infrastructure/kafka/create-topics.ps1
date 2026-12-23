# Creates required Tallipay Phase 8 Kafka topics in the local Docker Kafka broker
docker exec tallipay-kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 --create --if-not-exists --topic payment.succeeded --partitions 3 --replication-factor 1
docker exec tallipay-kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 --create --if-not-exists --topic payment.refunded --partitions 3 --replication-factor 1
docker exec tallipay-kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 --list
