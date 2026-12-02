# Mautic as upstream ships it, with what its SAML sign-in needs to work.
ARG MAUTIC_VERSION
FROM mautic/mautic:${MAUTIC_VERSION}-apache

# https behind the published address (see the file).
COPY apache/mautic-https.conf /etc/apache2/conf-enabled/mautic-https.conf

# Three files of the SAML libraries Mautic uses (javer/lightsaml, javer/sp-bundle), each the
# file of this Mautic version with one fix:
# - DefaultController.php: $this->container->getParameter() no longer exists in Symfony 6;
#   it is $this->getParameter() (https://github.com/mautic/mautic/issues/14808).
# - FlushRequestStatesAction.php, RepeatedIdValidatorAction.php: Authentik's page posts its
#   signed answer twice, a few milliseconds apart (its auto-submit page submits the form at
#   every redraw), and the browser shows what the second post gets. Unchanged, Mautic refuses
#   that post ("repeated ID"), or both posts store the id at once and the second fails on the
#   database's unique key: an error page, while the post the browser dropped signed the person
#   in. Here one post at a time is looked at, and the second is let in when it is the same post
#   again: the same answer from the same address and browser within ten seconds. Any other
#   repeat of an answer is refused, as before. The request an answer belongs to is kept for
#   its two minutes instead of being forgotten at the first post.
# They replace the files of exactly this version: check them against the new files when
# MAUTIC_VERSION changes.
COPY --chown=www-data:www-data patches/DefaultController.php /var/www/html/vendor/javer/sp-bundle/src/LightSaml/SpBundle/Controller/DefaultController.php
COPY --chown=www-data:www-data patches/FlushRequestStatesAction.php /var/www/html/vendor/javer/lightsaml/src/LightSaml/Action/Profile/FlushRequestStatesAction.php
COPY --chown=www-data:www-data patches/RepeatedIdValidatorAction.php /var/www/html/vendor/javer/lightsaml/src/LightSaml/Action/Assertion/Inbound/RepeatedIdValidatorAction.php
