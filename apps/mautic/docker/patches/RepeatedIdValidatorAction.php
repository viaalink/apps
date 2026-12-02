<?php

/*
 * This file is part of the LightSAML-Core package.
 *
 * (c) Milos Tomic <tmilos@lightsaml.com>
 *
 * This source file is subject to the MIT license that is bundled
 * with this source code in the file LICENSE.
 */

namespace LightSaml\Action\Assertion\Inbound;

use LightSaml\Action\Assertion\AbstractAssertionAction;
use LightSaml\Context\Profile\AssertionContext;
use LightSaml\Context\Profile\Helper\LogHelper;
use LightSaml\Error\LightSamlContextException;
use LightSaml\Store\Id\IdStoreInterface;
use Psr\Log\LoggerInterface;

/**
 * 4.1.4.5  POST-Specific Processing Rules
 * The service provider MUST ensure that bearer assertions are not replayed, by maintaining the set of used
 * ID values for the length of time for which the assertion would be considered valid based on the
 * NotOnOrAfter attribute in the <SubjectConfirmationData>.
 */
class RepeatedIdValidatorAction extends AbstractAssertionAction
{
    /** @var IdStoreInterface */
    protected $idStore;

    public function __construct(LoggerInterface $logger, IdStoreInterface $idStore)
    {
        parent::__construct($logger);

        $this->idStore = $idStore;
    }

    /**
     * @return void
     */
    protected function doExecute(AssertionContext $context)
    {
        if ($context->getAssertion()->hasBearerSubject()) {
            $this->validateBearerAssertion($context);
        }
    }

    /**
     * @throws \LightSaml\Error\LightSamlContextException
     */
    protected function validateBearerAssertion(AssertionContext $context)
    {
        if (null == $context->getAssertion()->getId()) {
            $message = 'Bearer Assertion must have ID attribute';
            $this->logger->error($message, LogHelper::getActionErrorContext($context, $this));
            throw new LightSamlContextException($context, $message);
        }

        if (null == $context->getAssertion()->getIssuer()) {
            $message = 'Bearer Assertion must have Issuer element';
            $this->logger->error($message, LogHelper::getActionErrorContext($context, $this));
            throw new LightSamlContextException($context, $message);
        }

        $issuer = $context->getAssertion()->getIssuer()->getValue();
        $id = $context->getAssertion()->getId();

        // The one change to this file. Authentik's page posts its answer twice, a few
        // milliseconds apart, and the browser shows what the second post gets. Unchanged,
        // both posts find the id unused and both store it: the second fails on the
        // database's unique key and the person gets an error page while the first, which the
        // browser dropped, signed them in. Here one post at a time looks the id up and stores
        // it, and the second is let in when it is the same post again: the same answer, from
        // the same address and browser, within ten seconds. Any other repeat is refused, as
        // the rule above this class asks.
        $seen = $this->openSeen($issuer, $id);
        try {
            if ($this->idStore->has($issuer, $id)) {
                if ($seen && $this->isSamePostAgain($seen, $context)) {
                    $this->logger->info(
                        sprintf("Assertion id '%s' of issuer '%s' posted twice by one browser", $id, $issuer),
                        LogHelper::getActionContext($context, $this)
                    );

                    return;
                }
                $message = sprintf("Repeated assertion id '%s' of issuer '%s'", $id, $issuer);
                $this->logger->error($message, LogHelper::getActionErrorContext($context, $this, [
                    'id' => $id,
                    'issuer' => $issuer,
                ]));
                throw new LightSamlContextException($context, $message);
            }

            $this->idStore->set($issuer, $id, $this->getIdExpiryTime($context));
            if ($seen) {
                ftruncate($seen, 0);
                rewind($seen);
                fwrite($seen, time().' '.$this->postMark($context));
                fflush($seen);
            }
        } finally {
            if ($seen) {
                flock($seen, LOCK_UN);
                fclose($seen);
            }
        }
    }

    /** How long after an answer was used the same post may come once more, in seconds. */
    private const SAME_POST_SECONDS = 10;

    /**
     * A file for this answer, held by one request at a time. Null when it cannot be had:
     * then every repeat is refused.
     *
     * @return resource|null
     */
    private function openSeen(string $issuer, string $id)
    {
        $dir = sys_get_temp_dir().'/saml-answers-seen';
        if (!is_dir($dir) && !@mkdir($dir, 0700, true) && !is_dir($dir)) {
            return null;
        }
        // Answers of earlier sign-ins are of no use any more.
        foreach (glob($dir.'/*') ?: [] as $old) {
            if (@filemtime($old) < time() - 600) {
                @unlink($old);
            }
        }
        $file = @fopen($dir.'/'.hash('sha256', $issuer.'|'.$id), 'c+');
        if (!$file) {
            return null;
        }
        if (!flock($file, LOCK_EX)) {
            fclose($file);

            return null;
        }

        return $file;
    }

    /**
     * True when this post is the one that used the answer, come again within seconds.
     *
     * @param resource $seen
     */
    private function isSamePostAgain($seen, AssertionContext $context): bool
    {
        rewind($seen);
        $parts = explode(' ', (string) stream_get_contents($seen), 2);
        if (2 !== count($parts) || !ctype_digit($parts[0])) {
            return false;
        }

        return time() - (int) $parts[0] <= self::SAME_POST_SECONDS
            && hash_equals($parts[1], $this->postMark($context));
    }

    /** What tells one post from another: who sent it, with which browser, and the answer itself. */
    private function postMark(AssertionContext $context): string
    {
        $request = $context->getProfileContext()->getHttpRequest();

        return hash('sha256', implode('|', [
            (string) $request->getClientIp(),
            (string) $request->headers->get('User-Agent'),
            hash('sha256', (string) $request->request->get('SAMLResponse')),
        ]));
    }

    /**
     * @throws \LogicException
     * @throws \LightSaml\Error\LightSamlValidationException
     *
     * @return \DateTime
     */
    protected function getIdExpiryTime(AssertionContext $context)
    {
        /** @var \DateTime $result */
        $result = null;
        $bearerConfirmations = $context->getAssertion()->getSubject()->getBearerConfirmations();
        if (null == $bearerConfirmations) {
            throw new \LogicException('Bearer assertion must have bearer subject confirmations');
        }

        foreach ($bearerConfirmations as $subjectConfirmation) {
            if (null == $subjectConfirmation->getSubjectConfirmationData()) {
                $message = 'Bearer SubjectConfirmation must have SubjectConfirmationData element';
                $this->logger->error($message, LogHelper::getActionErrorContext($context, $this));
                throw new LightSamlContextException($context, $message);
            }

            $dt = $subjectConfirmation->getSubjectConfirmationData()->getNotOnOrAfterDateTime();
            if (null == $dt) {
                $message = 'Bearer SubjectConfirmation must have NotOnOrAfter attribute';
                $this->logger->error($message, LogHelper::getActionErrorContext($context, $this));
                throw new LightSamlContextException($context, $message);
            }

            if (null == $result || $result->getTimestamp() < $dt->getTimestamp()) {
                $result = $dt;
            }
        }

        if (null == $result) {
            $message = 'Unable to find NotOnOrAfter attribute in bearer assertion';
            $this->logger->error($message, LogHelper::getActionErrorContext($context, $this));
            throw new LightSamlContextException($context, $message);
        }

        return $result;
    }
}
